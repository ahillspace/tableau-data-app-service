import type { Readable } from "node:stream";
import { HttpRequest } from "@smithy/core/protocols";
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
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  } catch {
    throw invalid([{ path: "body", rule: "aws-json-object" }]);
  }
  const date = now();
  if (credentials.expiresAt && Date.parse(credentials.expiresAt) <= date.getTime())
    throw new ServiceError(409, "needs-authorization", "The AWS session credentials have expired", {
      upstream: "not-sent",
    });
  signal.throwIfAborted();
  const signer = new SignatureV4({
    region,
    service,
    sha256: Hash.bind(null, "sha256"),
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
    },
  });
  const signed = await signer.sign(
    new HttpRequest({
      protocol: "https:",
      hostname: url.hostname,
      method: "POST",
      path: "/",
      headers: { host: url.host, "content-type": type, "x-amz-target": target },
      body,
    }),
    { signingDate: date },
  );
  request.headers = Object.entries(signed.headers);
  return body;
}
