import type { Readable } from "node:stream";
import { invalid, ServiceError } from "../platform/errors.ts";

export async function readCredentialBody(
  source: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
  profile: "aws" | "plaid",
): Promise<Buffer> {
  signal.throwIfAborted();
  const maxBody = profile === "aws" ? 1024 * 1024 : 64 * 1024;
  const tooLarge = () =>
    new ServiceError(
      413,
      `${profile}-request-too-large`,
      profile === "aws"
        ? "AWS JSON requests accept at most 1 MiB"
        : "Plaid reporting requests accept at most 64 KiB",
      {
        upstream: "not-sent",
      },
    );
  if (source == null) throw invalid([{ path: "body", rule: profile + "-json-body-required" }]);
  if (Buffer.isBuffer(source) || typeof source === "string") {
    if (Buffer.byteLength(source) > maxBody) throw tooLarge();
    return Buffer.isBuffer(source) ? source : Buffer.from(source);
  }
  const chunks: Buffer[] = [];
  let length = 0;
  const abort = () => {
    source.destroy(new Error("Request cancelled"));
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
export function parseCredentialObject(
  body: Buffer,
  profile: "aws" | "plaid",
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw invalid([{ path: "body", rule: profile + "-json-object" }]);
  }
}
