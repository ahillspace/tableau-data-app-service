import type { Readable } from "node:stream";
import { buildQueryString, escapeUri, HttpRequest } from "@smithy/core/protocols";
import { Hash } from "@smithy/core/serde";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsJsonService, CredentialInput, Placement } from "../contracts/operator.ts";
import { invalid, ServiceError } from "../platform/errors.ts";
import type { OutgoingRequest } from "./types.ts";

type AwsPlacement = Extract<Placement, { kind: "aws-sigv4" }>;
type AwsCredential = Extract<CredentialInput, { kind: "aws" }>;
const maxBody = 1024 * 1024;
const protocols = {
  athena: { prefix: "AmazonAthena.", contentType: "application/x-amz-json-1.1" },
  ce: { prefix: "AWSInsightsIndexService.", contentType: "application/x-amz-json-1.1" },
  dynamodb: { prefix: "DynamoDB_20120810.", contentType: "application/x-amz-json-1.0" },
  glue: { prefix: "AWSGlue.", contentType: "application/x-amz-json-1.1" },
  "redshift-data": { prefix: "RedshiftData.", contentType: "application/x-amz-json-1.1" },
  logs: { prefix: "Logs_20140328.", contentType: "application/x-amz-json-1.1" },
} satisfies Record<AwsJsonService, { prefix: string; contentType: string }>;

async function payload(
  source: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  const tooLarge = () =>
    new ServiceError(413, "aws-request-too-large", "AWS JSON requests accept at most 1 MiB", {
      upstream: "not-sent",
    });
  if (source == null) throw invalid([{ path: "body", rule: "aws-json-body-required" }]);
  if (Buffer.isBuffer(source) || typeof source === "string") {
    if (Buffer.byteLength(source) > maxBody) throw tooLarge();
    return Buffer.isBuffer(source) ? source : Buffer.from(source);
  }
  const chunks: Buffer[] = [];
  let length = 0;
  const abort = () => {
    source.destroy(new Error("AWS request cancelled"));
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    // A native request can be an HTTP socket-backed stream. Preserve it for the 413 response.
    for await (const chunk of source.iterator({ destroyOnReturn: false })) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += data.length;
      if (length > maxBody) throw tooLarge();
      chunks.push(data);
    }
    return Buffer.concat(chunks, length);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
function validateJsonObject(body: Buffer) {
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  } catch {
    throw invalid([{ path: "body", rule: "aws-json-object" }]);
  }
}
/** Signs only the fixed commercial AWS JSON-RPC service origin and exact bytes that will be sent. */
export async function signAwsRequest(
  placement: AwsPlacement,
  credentials: AwsCredential,
  url: URL,
  request: OutgoingRequest,
  source: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
  now: () => Date,
) {
  const { service, region } = placement;
  const { prefix, contentType } = protocols[service];
  if (
    url.href !== `https://${service}.${region}.amazonaws.com/` ||
    request.target !== "/" ||
    request.method !== "POST"
  )
    throw invalid([{ path: "path", rule: "aws-json-service-root-post" }]);
  const values = (key: string) =>
    request.headers.filter(([k]) => k.toLowerCase() === key).map(([, v]) => v);
  const [target, ...otherTargets] = values("x-amz-target"),
    [type, ...otherTypes] = values("content-type");
  if (
    !target ||
    otherTargets.length ||
    !target.startsWith(prefix) ||
    !/^[A-Za-z][A-Za-z0-9]{0,95}$/.test(target.slice(prefix.length))
  )
    throw invalid([{ path: "x-amz-target", rule: "one-matching-aws-action" }]);
  if (type?.toLowerCase() !== contentType || otherTypes.length)
    throw invalid([{ path: "content-type", rule: contentType }]);
  const body = await payload(source, signal);
  validateJsonObject(body);
  request.headers = await signedHeaders(
    service,
    region,
    credentials,
    new HttpRequest({
      protocol: "https:",
      hostname: url.hostname,
      method: "POST",
      path: "/",
      headers: { host: url.host, "content-type": type, "x-amz-target": target },
      body,
    }),
    signal,
    now(),
  );
  return body;
}

async function signedHeaders(
  service: AwsJsonService | "s3" | "bedrock",
  region: string,
  credentials: AwsCredential,
  request: HttpRequest,
  signal: AbortSignal,
  date: Date,
): Promise<[string, string][]> {
  if (credentials.expiresAt && Date.parse(credentials.expiresAt) <= date.getTime())
    throw new ServiceError(409, "needs-authorization", "The AWS session credentials have expired", {
      upstream: "not-sent",
    });
  signal.throwIfAborted();
  const signer = new SignatureV4({
    region,
    service,
    uriEscapePath: service !== "s3",
    sha256: Hash.bind(null, "sha256"),
    credentials,
  });
  const signed = await signer.sign(request, { signingDate: date });
  return Object.entries(signed.headers);
}

const listParameters = new Set([
  "list-type",
  "prefix",
  "max-keys",
  "delimiter",
  "encoding-type",
  "continuation-token",
  "start-after",
  "fetch-owner",
]);
const objectParameters = new Set(["versionId", "partNumber"]);
const readHeaders = new Set([
  "accept",
  "accept-encoding",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
  "range",
  "x-amz-checksum-mode",
  "x-amz-expected-bucket-owner",
]);

/** S3 signs the exact URI-encoded object key, including repeated slashes, without double encoding. */
export async function signS3Read(
  placement: Extract<Placement, { kind: "aws-s3-read" }>,
  credentials: AwsCredential,
  url: URL,
  request: OutgoingRequest,
  body: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
  now: () => Date,
) {
  signal.throwIfAborted();
  const origin = `https://${placement.bucket}.s3.${placement.region}.amazonaws.com`;
  if (
    url.origin !== origin ||
    (request.method !== "GET" && request.method !== "HEAD") ||
    body != null
  )
    throw invalid([{ path: "request", rule: "s3-bodyless-read-on-bound-bucket" }]);
  const at = request.target.indexOf("?");
  const rawPath = at < 0 ? request.target : request.target.slice(0, at);
  const rawQuery = at < 0 ? "" : request.target.slice(at + 1);
  let path: string;
  try {
    if (!rawPath.startsWith("/") || rawPath.includes("#") || rawQuery.includes("#")) throw Error();
    path = rawPath
      .split("/")
      .map((segment) => {
        const literal = decodeURIComponent(segment);
        if (literal === "." || literal === ".." || /[\/\\\x00-\x1f\x7f]/u.test(literal))
          throw Error();
        return escapeUri(literal);
      })
      .join("/");
    decodeURIComponent(rawQuery); // Reject malformed escapes before URLSearchParams can replace them.
  } catch {
    throw invalid([{ path: "path", rule: "s3-literal-key-and-query" }]);
  }
  const allowed = path === "/" ? listParameters : objectParameters;
  const query: Record<string, string> = Object.create(null);
  for (const [key, value] of new URLSearchParams(rawQuery)) {
    if (!allowed.has(key) || Object.hasOwn(query, key))
      throw invalid([{ path: "query", rule: "s3-read-parameters" }]);
    query[key] = value;
  }
  if (
    path === "/" &&
    (request.method === "GET" ? query["list-type"] !== "2" : Object.keys(query).length > 0)
  )
    throw invalid([{ path: "query", rule: "s3-list-v2-or-head-bucket" }]);
  const headers: Record<string, string> = { host: url.host };
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (!readHeaders.has(key)) continue;
    if (Object.hasOwn(headers, key))
      throw invalid([{ path: "headers", rule: "one-s3-read-header" }]);
    headers[key] = value;
  }
  const encoded = buildQueryString(query);
  request.target = path + (encoded ? "?" + encoded : "");
  request.headers = await signedHeaders(
    "s3",
    placement.region,
    credentials,
    new HttpRequest({
      protocol: "https:",
      hostname: url.hostname,
      path,
      query,
      method: request.method,
      headers,
    }),
    signal,
    now(),
  );
  return null;
}

/** Bedrock Runtime signs under service "bedrock" and encodes its model ID as one path segment. */
export async function signBedrockInference(
  placement: Extract<Placement, { kind: "aws-bedrock-model" }>,
  credentials: AwsCredential,
  url: URL,
  request: OutgoingRequest,
  source: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
  now: () => Date,
) {
  const modelPath = "/model/" + encodeURIComponent(placement.modelId) + "/";
  if (
    url.origin !== `https://bedrock-runtime.${placement.region}.amazonaws.com` ||
    request.method !== "POST" ||
    (request.target !== modelPath + "converse" && request.target !== modelPath + "count-tokens")
  )
    throw invalid([{ path: "path", rule: "bound-bedrock-model-converse-or-count" }]);
  const types = request.headers.filter(([key]) => key.toLowerCase() === "content-type");
  if (types.length !== 1 || types[0]![1].toLowerCase() !== "application/json")
    throw invalid([{ path: "content-type", rule: "application/json" }]);
  const body = await payload(source, signal);
  validateJsonObject(body);
  request.headers = await signedHeaders(
    "bedrock",
    placement.region,
    credentials,
    new HttpRequest({
      protocol: "https:",
      hostname: url.hostname,
      method: "POST",
      path: request.target,
      headers: { host: url.host, "content-type": "application/json", accept: "application/json" },
      body,
    }),
    signal,
    now(),
  );
  return body;
}
