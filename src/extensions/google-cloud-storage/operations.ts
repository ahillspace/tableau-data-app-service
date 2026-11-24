import { z } from "zod";
import { readProviderJson } from "../http-json.ts";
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
  verifyMd5,
} from "../object-report.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const provider = "google-cloud-storage",
  host = "https://storage.googleapis.com/storage/v1";
const bucket = z
  .string()
  .min(3)
  .max(222)
  .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/);
const decimal = z.string().regex(/^[0-9]{1,30}$/);
const object = z.object({
  name: z.union([reportPath, reportPrefix]),
  bucket: z.string(),
  generation: decimal,
  metageneration: decimal.optional(),
  size: decimal,
  contentType: z.string().optional(),
  contentEncoding: z.string().optional(),
  crc32c: z.string().optional(),
  md5Hash: z.string().optional(),
  etag: z.string().optional(),
  timeCreated: z.string().optional(),
  updated: z.string().optional(),
  storageClass: z.string().optional(),
});
const options = z.strictObject({ bucket, prefix: reportPrefix, ...reportOptions });
const file = z.strictObject({ objectName: reportPath, generation: decimal.optional() });
const fields =
  "name,bucket,generation,metageneration,size,contentType,contentEncoding,crc32c,md5Hash,etag,timeCreated,updated,storageClass";
const requirements = {
  apiHosts: [host],
  authentication: ["jwt_bearer", "authorization_code"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
const errors = [
  `${provider}-http-error`,
  `${provider}-rate-limited`,
  `${provider}-invalid-response`,
  `${provider}-response-too-large`,
  `${provider}-invalid-report`,
  `${provider}-checksum-mismatch`,
  `${provider}-report-too-large-or-encoded`,
];
function route(o: z.output<typeof options>, name?: string) {
  return `/b/${encodeURIComponent(o.bucket)}/o${name === undefined ? "" : `/${encodeURIComponent(boundedObject(name, o.prefix))}`}`;
}
function scope(value: z.output<typeof object>, o: z.output<typeof options>) {
  if (value.bucket !== o.bucket || !value.name.startsWith(o.prefix))
    throw reportFailure(provider, "invalid-response");
}
async function metadata(c: ProviderContext, i: z.output<typeof file>, o: z.output<typeof options>) {
  const q = new URLSearchParams({
    fields,
    projection: "noAcl",
    ...(i.generation ? { generation: i.generation } : {}),
  });
  const parsed = object.safeParse(
    await readProviderJson(
      await c.upstream.request({
        host,
        path: `${route(o, i.objectName)}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      }),
      provider,
    ),
  );
  if (
    !parsed.success ||
    parsed.data.name !== i.objectName ||
    (i.generation && parsed.data.generation !== i.generation)
  )
    throw reportFailure(provider, "invalid-response");
  scope(parsed.data, o);
  return parsed.data;
}
export const googleCloudStorageProvider: ProviderPackage = {
  id: provider,
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: `${provider}.objects.list`,
      contractMajor: 1,
      description:
        "List projected object generations/checksums under a fixed bucket/prefix; no ACLs, metadata secrets or media links",
      requirements,
      options,
      input: z.strictObject({
        pageToken: z.string().min(1).max(16384).optional(),
        maxResults: z.number().int().min(1).max(1000).default(100),
        versions: z.boolean().default(false),
      }),
      output: z.object({ items: z.array(object), nextPageToken: z.string().optional() }),
      example: {},
      errors,
      async run(c) {
        const q = new URLSearchParams({
          prefix: c.options.prefix,
          maxResults: String(c.input.maxResults),
          projection: "noAcl",
          fields: `kind,items(${fields}),nextPageToken`,
          versions: String(c.input.versions),
          ...(c.input.pageToken ? { pageToken: c.input.pageToken } : {}),
        });
        const parsed = z
          .object({
            kind: z.literal("storage#objects"),
            items: z.array(object).optional(),
            nextPageToken: z.string().min(1).max(16384).optional(),
          })
          .safeParse(
            await readProviderJson(
              await c.upstream.request({
                host,
                path: `${route(c.options)}?${q}`,
                method: "GET",
                headers: [["accept", "application/json"]],
              }),
              provider,
            ),
          );
        if (
          !parsed.success ||
          (parsed.data.nextPageToken !== undefined &&
            parsed.data.nextPageToken === c.input.pageToken)
        )
          throw reportFailure(provider, "invalid-response");
        for (const entry of parsed.data.items ?? []) scope(entry, c.options);
        return {
          items: parsed.data.items ?? [],
          ...(parsed.data.nextPageToken ? { nextPageToken: parsed.data.nextPageToken } : {}),
        };
      },
    }),
    defineOperation({
      name: `${provider}.objects.get`,
      contractMajor: 1,
      description:
        "Read projected metadata for a literal object/generation within the operator prefix",
      requirements,
      options,
      input: file,
      output: object,
      example: { objectName: "reports/monthly.csv" },
      errors,
      run: (c) => metadata(c, c.input, c.options),
    }),
    defineOperation({
      name: `${provider}.reports.read`,
      contractMajor: 1,
      description:
        "Read a complete bounded UTF8 CSV/JSON report pinned to metadata generation and return only operator-selected columns",
      requirements,
      options,
      input: file.extend({ format: z.enum(["csv", "json"]) }),
      output: z.object({ object, table: reportTable, checksumVerified: z.boolean() }),
      example: { objectName: "reports/monthly.csv", format: "csv" },
      errors,
      async run(c) {
        const meta = await metadata(c, c.input, c.options);
        if (
          BigInt(meta.size) > BigInt(c.options.maxBytes) ||
          (meta.contentEncoding && meta.contentEncoding !== "identity")
        )
          throw reportFailure(provider, "report-too-large-or-encoded");
        const q = new URLSearchParams({
          alt: "media",
          generation: meta.generation,
          ifGenerationMatch: meta.generation,
        });
        const response = await c.upstream.request({
          host,
          path: `${route(c.options, c.input.objectName)}?${q}`,
          method: "GET",
          headers: [["accept-encoding", "identity"]],
        });
        const actualGeneration = responseHeader(response, "x-goog-generation", provider);
        if (actualGeneration !== undefined && actualGeneration !== meta.generation) {
          response.body.destroy();
          throw reportFailure(provider, "invalid-response");
        }
        const bytes = await reportBytes(response, provider, c.options.maxBytes);
        if (BigInt(bytes.length) !== BigInt(meta.size)) throw reportFailure(provider);
        let checksumVerified = false;
        if (meta.crc32c) {
          if (crc32c(bytes) !== meta.crc32c) throw reportFailure(provider, "checksum-mismatch");
          checksumVerified = true;
        }
        if (meta.md5Hash)
          checksumVerified = verifyMd5(bytes, meta.md5Hash, provider) || checksumVerified;
        return {
          object: meta,
          table: parseObjectReport(bytes, c.input.format, c.options, provider),
          checksumVerified,
        };
      },
    }),
  ],
};
