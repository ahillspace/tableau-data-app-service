import type { Readable } from "node:stream";
import { invalid } from "../platform/errors.ts";
import { parseCredentialObject, readCredentialBody } from "./request-body.ts";
import type { OutgoingRequest } from "./types.ts";

const reportPaths = new Set(["/accounts/get", "/transactions/sync", "/investments/holdings/get"]);

/** Supply app keys in headers and the owner's item token in the JSON body of a fixed Plaid read. */
export async function preparePlaidRead(
  clientId: string,
  secret: string,
  item: string,
  origin: string,
  url: URL,
  outgoing: OutgoingRequest,
  source: Readable | Buffer | string | null | undefined,
  signal: AbortSignal,
) {
  if (url.origin !== origin || outgoing.method !== "POST" || !reportPaths.has(outgoing.target))
    throw invalid([{ path: "path", rule: "fixed-plaid-item-read" }]);
  const type = outgoing.headers.filter(([k]) => k.toLowerCase() === "content-type");
  if (type.length !== 1 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type[0]![1]))
    throw invalid([{ path: "content-type", rule: "application/json" }]);
  const raw = await readCredentialBody(source, signal, "plaid");
  const object = parseCredentialObject(raw, "plaid");
  for (const key of Object.keys(object)) {
    if (
      key !== "options" &&
      !(outgoing.target === "/transactions/sync" && (key === "cursor" || key === "count"))
    )
      throw invalid([{ path: "body", rule: "plaid-read-fields-only" }]);
  }
  outgoing.headers = [
    ["host", url.host],
    ["accept", "application/json"],
    ["content-type", "application/json"],
    ["plaid-version", "2020-09-14"],
    ["plaid-client-id", clientId],
    ["plaid-secret", secret],
  ];
  return Buffer.from(JSON.stringify({ ...object, access_token: item }), "utf8");
}
