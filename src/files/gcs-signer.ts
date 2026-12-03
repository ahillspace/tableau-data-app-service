import { createHash, createHmac } from "node:crypto";
import { HttpRequest } from "@smithy/core/protocols";
import { getCanonicalHeaders, getCanonicalQuery } from "@smithy/signature-v4";

/**
 * Signs S3-protocol requests for the Cloud Storage XML API with Google's own HMAC scheme.
 *
 * Cloud Storage reads AWS4-HMAC-SHA256 requests as S3 interoperability calls and refuses any
 * `x-goog-*` header on them, so its create-only precondition (`x-goog-if-generation-match`) can
 * only be sent on a GOOG4-HMAC-SHA256 request. GOOG4 in turn refuses `x-amz-*` headers, so this
 * signer translates the S3 SDK's request into the native header set before signing:
 *
 * - `If-None-Match: *` becomes `x-goog-if-generation-match: 0` (Cloud Storage ignores the former);
 * - `x-amz-meta-*` becomes `x-goog-meta-*`;
 * - an SDK request checksum (`x-amz-checksum-*`) becomes `Content-MD5` over the in-memory body,
 *   the integrity header Cloud Storage requires on multi-object delete;
 * - SDK telemetry and AWS signing headers are dropped;
 * - any other `x-amz-*` header is refused rather than sent with unknown meaning.
 */
export class GcsHmacSigner {
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;

  constructor(credentials: { accessKeyId: string; secretAccessKey: string }) {
    this.#accessKeyId = credentials.accessKeyId;
    this.#secretAccessKey = credentials.secretAccessKey;
  }

  async sign(request: HttpRequest, options: { signingDate?: Date } = {}): Promise<HttpRequest> {
    const signed = HttpRequest.clone(request);
    signed.headers = nativeHeaders(signed);
    const stamp = timestamp(options.signingDate ?? new Date());
    const day = stamp.slice(0, 8);
    const scope = `${day}/auto/storage/goog4_request`;
    signed.headers.host = signed.port ? `${signed.hostname}:${signed.port}` : signed.hostname;
    signed.headers["x-goog-date"] = stamp;
    signed.headers["x-goog-content-sha256"] = payloadHash(signed.body);

    const canonicalHeaders = getCanonicalHeaders(signed);
    const names = Object.keys(canonicalHeaders).sort();
    const canonicalRequest = [
      signed.method.toUpperCase(),
      signed.path,
      getCanonicalQuery(signed),
      ...names.map((name) => `${name}:${canonicalHeaders[name]}`),
      "",
      names.join(";"),
      signed.headers["x-goog-content-sha256"],
    ].join("\n");
    const stringToSign = ["GOOG4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join(
      "\n",
    );
    let key = hmac(`GOOG4${this.#secretAccessKey}`, day);
    for (const part of scope.split("/").slice(1)) key = hmac(key, part);
    const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
    signed.headers.authorization = `GOOG4-HMAC-SHA256 Credential=${this.#accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
    return signed;
  }
}

const dropped = new Set([
  "authorization",
  "x-amz-date",
  "x-amz-content-sha256",
  "x-amz-user-agent",
  "x-amz-sdk-checksum-algorithm",
  "amz-sdk-invocation-id",
  "amz-sdk-request",
]);

function nativeHeaders(request: HttpRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  let checksum = false;
  for (const [rawName, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (dropped.has(name)) continue;
    if (name === "if-none-match") {
      if (value.trim() !== "*")
        throw new Error("Cloud Storage supports only the create-only If-None-Match: * condition");
      headers["x-goog-if-generation-match"] = "0";
    } else if (name.startsWith("x-amz-checksum-")) {
      checksum = true;
    } else if (name.startsWith("x-amz-meta-")) {
      headers[`x-goog-meta-${name.slice("x-amz-meta-".length)}`] = value;
    } else if (name.startsWith("x-amz-")) {
      throw new Error(`Cloud Storage request carries an unsupported ${name} header`);
    } else {
      headers[name] = value;
    }
  }
  if (checksum) {
    const body = bytes(request.body);
    if (!body) throw new Error("Cloud Storage request checksum needs an in-memory body");
    headers["content-md5"] = createHash("md5").update(body).digest("base64");
  }
  return headers;
}

function bytes(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return undefined;
}

function payloadHash(body: unknown): string {
  const known = bytes(body);
  return known ? sha256Hex(known) : "UNSIGNED-PAYLOAD";
}

const sha256Hex = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();
const timestamp = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
