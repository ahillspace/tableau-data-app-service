import { createHash } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
import { readProviderBytes } from "./http-json.ts";
import type { ProviderResponse } from "./provider.ts";
export const reportPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (v) =>
      !/[\\%?#\u0000-\u001f\u007f]/.test(v) &&
      v.split("/").every((s) => s !== "" && s !== "." && s !== ".."),
    "Use literal nonempty path segments without traversal or encoded separators",
  );
export const reportPrefix = z
  .string()
  .min(2)
  .max(1024)
  .refine(
    (v) => v.endsWith("/") && reportPath.safeParse(v.slice(0, -1)).success,
    "Use a nonempty literal prefix ending in /",
  );
export const reportOptions = {
  columns: z
    .array(z.string().min(1).max(255))
    .min(1)
    .max(100)
    .refine((v) => new Set(v).size === v.length, "Columns must be unique"),
  maxRows: z.number().int().min(1).max(10000).default(1000),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(8 * 1024 * 1024)
    .default(2 * 1024 * 1024),
};
export const reportTable = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.json())),
  rowCount: z.number().int().nonnegative(),
});
export function reportFailure(provider: string, kind = "invalid-report") {
  return new ServiceError(
    502,
    `${provider}-${kind}`,
    "Object report is invalid, incomplete or exceeds the configured reporting bound",
    { upstream: "may-have-been-sent" },
  );
}
export function boundedObject(name: string, prefix: string) {
  if (!reportPath.safeParse(name).success || !name.startsWith(prefix))
    throw new ServiceError(
      400,
      "invalid-input",
      "Object is outside the configured literal prefix",
      { upstream: "not-sent" },
    );
  return name;
}
export function responseHeader(response: ProviderResponse, name: string, provider: string) {
  const values = response.headers.filter(([k]) => k.toLowerCase() === name.toLowerCase());
  if (values.length > 1) {
    response.body.destroy();
    throw reportFailure(provider, "invalid-response");
  }
  return values[0]?.[1];
}
export async function reportBytes(response: ProviderResponse, provider: string, maxBytes: number) {
  if (response.status < 200 || response.status >= 300) return readProviderBytes(response, provider);
  if (response.status !== 200) {
    response.body.destroy();
    throw reportFailure(provider);
  }
  const encoding = responseHeader(response, "content-encoding", provider);
  const length = responseHeader(response, "content-length", provider);
  if (
    (encoding && encoding.toLowerCase() !== "identity") ||
    (length &&
      (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > maxBytes))
  ) {
    response.body.destroy();
    throw reportFailure(provider, "report-too-large-or-encoded");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of response.body) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += bytes.length;
    if (size > maxBytes) {
      response.body.destroy();
      throw reportFailure(provider, "response-too-large");
    }
    chunks.push(bytes);
  }
  if (length !== undefined && size !== Number(length)) throw reportFailure(provider);
  return Buffer.concat(chunks, size);
}
function csv(text: string, maxRows: number) {
  const records: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false,
    closed = false,
    active = false;
  const field = () => {
    row.push(cell);
    if (row.length > 500) throw Error();
    cell = "";
    closed = false;
    active = true;
  };
  const line = () => {
    field();
    records.push(row);
    if (records.length > maxRows + 1) throw Error();
    row = [];
    active = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += c;
      continue;
    }
    if (c === '"') {
      if (cell.length || closed) throw Error();
      quoted = true;
      active = true;
    } else if (c === ",") field();
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      line();
    } else {
      if (closed) throw Error();
      cell += c;
      active = true;
    }
  }
  if (quoted) throw Error();
  if (active || row.length || cell.length || closed) line();
  const columns = records.shift();
  if (
    !columns?.length ||
    columns.some((c) => !c) ||
    new Set(columns).size !== columns.length ||
    records.some((r) => r.length !== columns.length)
  )
    throw Error();
  return { columns, rows: records };
}
function boundedJson(value: unknown) {
  const pending = [{ value, depth: 0 }];
  while (pending.length) {
    const v = pending.pop()!;
    if (
      v.depth > 32 ||
      (typeof v.value === "number" &&
        (!Number.isFinite(v.value) ||
          (Number.isInteger(v.value) && !Number.isSafeInteger(v.value))))
    )
      throw Error();
    if (v.value && typeof v.value === "object")
      for (const child of Object.values(v.value))
        pending.push({ value: child, depth: v.depth + 1 });
  }
}
export function parseObjectReport(
  bytes: Buffer,
  format: "csv" | "json" | "ndjson",
  options: { columns: string[]; maxRows: number },
  provider: string,
) {
  try {
    let text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let rows: z.JSONType[][];
    if (format === "csv") {
      const parsed = csv(text, options.maxRows);
      const positions = options.columns.map((c) => parsed.columns.indexOf(c));
      if (positions.some((p) => p < 0)) throw Error();
      rows = parsed.rows.map((r) => positions.map((p) => r[p]!));
    } else {
      let raw: unknown;
      if (format === "ndjson") {
        const lines = text.split(/\r?\n/);
        if (lines.at(-1) === "") lines.pop();
        if (lines.length > options.maxRows || lines.some((line) => !line.trim())) throw Error();
        raw = lines.map((line) => JSON.parse(line));
      } else raw = JSON.parse(text);
      if (!Array.isArray(raw) || raw.length > options.maxRows) throw Error();
      rows = raw.map((item) => {
        if (
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          options.columns.some((c) => !Object.hasOwn(item, c))
        )
          throw Error();
        const selected = options.columns.map((c) => (item as Record<string, z.JSONType>)[c]!);
        boundedJson(selected);
        return selected;
      });
    }
    return { columns: options.columns, rows, rowCount: rows.length };
  } catch {
    throw reportFailure(provider);
  }
}
export function verifyMd5(bytes: Buffer, expected: string | undefined, provider: string) {
  if (expected === undefined) return false;
  const decoded = Buffer.from(expected, "base64");
  if (
    decoded.length !== 16 ||
    decoded.toString("base64") !== expected ||
    !createHash("md5").update(bytes).digest().equals(decoded)
  )
    throw reportFailure(provider, "checksum-mismatch");
  return true;
}
/** CRC32C Castagnoli, encoded as the four big-endian bytes used by Cloud Storage JSON metadata. */
export function crc32c(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? 0x82f63b78 ^ (crc >>> 1) : crc >>> 1;
  }
  const result = Buffer.alloc(4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return result.toString("base64");
}
