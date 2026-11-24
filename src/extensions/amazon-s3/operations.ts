import { createHash } from "node:crypto";
import { z } from "zod";
import { s3Bucket, s3Region } from "../../contracts/s3.ts";
import { readProviderBytes } from "../http-json.ts";
import {
  boundedObject,
  crc32c,
  parseObjectReport,
  reportBytes,
  reportFailure,
  reportOptions,
  reportPath,
  reportPrefix,
  reportTable,
  responseHeader,
} from "../object-report.ts";
import { defineOperation, type ProviderPackage, type ProviderResponse } from "../provider.ts";
import { parseS3List } from "./xml.ts";

const provider = "amazon-s3";
const options = z.strictObject({
  bucket: s3Bucket,
  region: s3Region,
  prefix: reportPrefix,
  ...reportOptions,
  requestChecksums: z.boolean().default(false),
});
const etag = z.string().regex(/^"[\x21\x23-\x7e]{1,255}"$/);
const version = z
  .string()
  .min(1)
  .max(1024)
  .refine((s) => !/[\u0000-\u0020\u007f]/.test(s));
const algorithms = z.enum([
  "CRC32",
  "CRC32C",
  "CRC64NVME",
  "SHA1",
  "SHA256",
  "SHA512",
  "MD5",
  "XXHASH64",
  "XXHASH3",
  "XXHASH128",
]);
const checksumType = z.enum(["FULL_OBJECT", "COMPOSITE"]);
const checksum = z.object({ algorithm: algorithms, value: z.string().min(1).max(256) });
const identity = z.object({
  key: reportPath,
  etag,
  size: z.string().regex(/^\d{1,30}$/),
  lastModified: z.string().max(128),
  versionId: version.optional(),
  contentType: z.string().max(255).optional(),
  contentEncoding: z.string().max(255).optional(),
  checksumType: checksumType.optional(),
  checksums: z.array(checksum),
});
const file = z.strictObject({ objectName: reportPath, versionId: version.optional() });
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["aws-s3-read"] as const,
  connection: true,
};
const errors = [
  "http-error",
  "rate-limited",
  "invalid-response",
  "response-too-large",
  "invalid-report",
  "checksum-mismatch",
  "report-too-large-or-encoded",
].map((s) => `${provider}-${s}`);
const host = (o: z.output<typeof options>) => `https://${o.bucket}.s3.${o.region}.amazonaws.com`;
function path(i: z.output<typeof file>, o: z.output<typeof options>) {
  const key = boundedObject(i.objectName, o.prefix);
  const p = "/" + key.split("/").map(encodeURIComponent).join("/");
  return i.versionId ? `${p}?${new URLSearchParams({ versionId: i.versionId })}` : p;
}
function headers(o: z.output<typeof options>): [string, string][] {
  return [
    ["accept-encoding", "identity"],
    ...(o.requestChecksums ? [["x-amz-checksum-mode", "ENABLED"] as [string, string]] : []),
  ];
}
function properties(r: ProviderResponse, key: string) {
  const get = (name: string) => responseHeader(r, name, provider);
  const raw = {
    key,
    etag: get("etag"),
    size: get("content-length"),
    lastModified: get("last-modified"),
    versionId: get("x-amz-version-id"),
    contentType: get("content-type"),
    contentEncoding: get("content-encoding"),
    checksumType: get("x-amz-checksum-type"),
    checksums: algorithms.options.flatMap((algorithm) => {
      const value = get(`x-amz-checksum-${algorithm.toLowerCase()}`);
      return value ? [{ algorithm, value }] : [];
    }),
  };
  const p = identity.safeParse(
    Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)),
  );
  if (!p.success || get("x-amz-delete-marker") === "true")
    throw reportFailure(provider, "invalid-response");
  return p.data;
}
function crc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  const result = Buffer.alloc(4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return result.toString("base64");
}
function verify(bytes: Buffer, p: z.output<typeof identity>) {
  const verifiedAlgorithms: string[] = [],
    unverifiedAlgorithms: string[] = [];
  for (const c of p.checksums) {
    let actual: string | undefined;
    if (p.checksumType === "FULL_OBJECT") {
      if (c.algorithm === "CRC32C") actual = crc32c(bytes);
      else if (c.algorithm === "CRC32") actual = crc32(bytes);
      else if (["SHA1", "SHA256", "SHA512", "MD5"].includes(c.algorithm))
        actual = createHash(c.algorithm.toLowerCase()).update(bytes).digest("base64");
    }
    if (actual === undefined) unverifiedAlgorithms.push(c.algorithm);
    else {
      if (actual !== c.value) throw reportFailure(provider, "checksum-mismatch");
      verifiedAlgorithms.push(c.algorithm);
    }
  }
  return { verifiedAlgorithms, unverifiedAlgorithms };
}
const listOutput = z.object({
  items: z
    .array(
      z.object({
        key: z.union([reportPath, reportPrefix]),
        etag,
        size: z.string().regex(/^\d{1,30}$/),
        lastModified: z.string(),
        storageClass: z.string().optional(),
        checksumAlgorithms: z.array(algorithms),
        checksumType: checksumType.optional(),
      }),
    )
    .max(1000),
  isTruncated: z.boolean(),
  nextContinuationToken: z.string().min(1).max(16384).nullable(),
});
export const amazonS3Provider: ProviderPackage = {
  id: provider,
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "amazon-s3.objects.list",
      contractMajor: 1,
      description:
        "One ListObjectsV2 page under a fixed general-purpose bucket/prefix, projected identity/checksum metadata only.",
      requirements,
      options,
      input: z.strictObject({
        continuationToken: z.string().min(1).max(16384).optional(),
        maxKeys: z.int().min(1).max(1000).default(100),
      }),
      output: listOutput,
      example: { maxKeys: 100 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const q = new URLSearchParams({
          "list-type": "2",
          prefix: o.prefix,
          "max-keys": String(i.maxKeys),
          "encoding-type": "url",
          ...(i.continuationToken ? { "continuation-token": i.continuationToken } : {}),
        });
        const r = await c.upstream.request({
          host: host(o),
          path: `/?${q}`,
          method: "GET",
          headers: [
            ["accept", "application/xml"],
            ["accept-encoding", "identity"],
          ],
        });
        const p = parseS3List(await reportBytes(r, provider, 2 * 1024 * 1024), {
          ...o,
          maxKeys: i.maxKeys,
        });
        if (
          p.nextContinuationToken === i.continuationToken ||
          p.items.some((v) => !v.key.startsWith(o.prefix))
        )
          throw reportFailure(provider, "invalid-response");
        const validated = listOutput.safeParse(p);
        if (!validated.success) throw reportFailure(provider, "invalid-response");
        return validated.data;
      },
    }),
    defineOperation({
      name: "amazon-s3.objects.metadata",
      contractMajor: 1,
      description:
        "Read selected HEAD identity/version/checksum properties for one fixed-prefix object; no custom metadata, redirects or URLs.",
      requirements,
      options,
      input: file,
      output: identity,
      example: { objectName: "reports/monthly.csv" },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const r = await c.upstream.request({
          host: host(o),
          path: path(i, o),
          method: "HEAD",
          headers: headers(o),
        });
        await readProviderBytes(r, provider);
        if (r.status !== 200) throw reportFailure(provider, "invalid-response");
        const p = properties(r, i.objectName);
        if (i.versionId && p.versionId !== i.versionId)
          throw reportFailure(provider, "invalid-response");
        return p;
      },
    }),
    defineOperation({
      name: "amazon-s3.reports.read",
      contractMajor: 1,
      description:
        "One ETag-conditional full GET, optionally version-bound; bounded projected UTF-8 CSV, JSON-array or NDJSON report.",
      requirements,
      options,
      input: file.extend({ etag, format: z.enum(["csv", "json", "ndjson"]) }),
      output: z.object({
        object: identity,
        table: reportTable,
        verifiedAlgorithms: z.array(z.string()),
        unverifiedAlgorithms: z.array(z.string()),
      }),
      example: { objectName: "reports/monthly.csv", etag: '"observed-etag"', format: "csv" },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const r = await c.upstream.request({
          host: host(o),
          path: path(i, o),
          method: "GET",
          headers: [...headers(o), ["if-match", i.etag]],
        });
        const bytes = await reportBytes(r, provider, o.maxBytes);
        const p = properties(r, i.objectName);
        if (p.etag !== i.etag || (i.versionId && p.versionId !== i.versionId))
          throw reportFailure(provider, "invalid-response");
        return {
          object: p,
          table: parseObjectReport(bytes, i.format, o, provider),
          ...verify(bytes, p),
        };
      },
    }),
  ],
};
