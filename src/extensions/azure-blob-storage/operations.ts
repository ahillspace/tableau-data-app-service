import { z } from "zod";
import { readProviderBytes } from "../http-json.ts";
import {
  boundedObject,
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
import { parseBlobList } from "./xml.ts";

const provider = "azure-blob-storage";
export const azureBlobApiVersion = "2026-04-06";
const options = z.strictObject({
  account: z.string().regex(/^[a-z0-9]{3,24}$/),
  container: z
    .string()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  prefix: reportPrefix,
  ...reportOptions,
});
const version = z.iso.datetime();
const etag = z.string().regex(/^"[A-Za-z0-9._:-]{1,128}"$/);
const blob = z.object({
  name: z.union([reportPath, reportPrefix]),
  size: z.string().regex(/^[0-9]{1,30}$/),
  etag,
  contentType: z.string().max(255).optional(),
  contentEncoding: z.string().max(255).optional(),
  contentMd5: z
    .string()
    .regex(/^[A-Za-z0-9+/]{22}==$/)
    .optional(),
  lastModified: z
    .string()
    .max(128)
    .refine((v) => Number.isFinite(Date.parse(v)))
    .optional(),
  blobType: z.enum(["BlockBlob", "PageBlob", "AppendBlob"]).optional(),
  versionId: version.optional(),
  isCurrentVersion: z.boolean().optional(),
});
const file = z.strictObject({ objectName: reportPath, versionId: version.optional() });
const requirements = {
  authentication: ["client_credentials", "authorization_code"] as const,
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
const host = (o: z.output<typeof options>) =>
  `https://${o.account}.blob.core.windows.net/${o.container}`;
function path(name: string, o: z.output<typeof options>) {
  return `/${boundedObject(name, o.prefix).split("/").map(encodeURIComponent).join("/")}`;
}
function headers(extra: [string, string][] = []): [string, string][] {
  return [["x-ms-version", azureBlobApiVersion], ...extra];
}
async function metadata(c: ProviderContext, i: z.output<typeof file>, o: z.output<typeof options>) {
  const q = new URLSearchParams(i.versionId ? { versionid: i.versionId } : {});
  const response = await c.upstream.request({
    host: host(o),
    path: path(i.objectName, o) + (q.size ? `?${q}` : ""),
    method: "HEAD",
    headers: headers(),
  });
  await readProviderBytes(response, provider);
  if (response.status !== 200) throw reportFailure(provider, "invalid-response");
  const get = (name: string) => responseHeader(response, name, provider);
  const props = {
    name: i.objectName,
    size: get("content-length"),
    etag: get("etag"),
    contentType: get("content-type"),
    contentEncoding: get("content-encoding"),
    contentMd5: get("content-md5"),
    lastModified: get("last-modified"),
    blobType: get("x-ms-blob-type"),
    versionId: get("x-ms-version-id"),
  };
  const parsed = blob.safeParse(
    Object.fromEntries(Object.entries(props).filter(([, value]) => value !== undefined)),
  );
  if (!parsed.success || (i.versionId && parsed.data.versionId !== i.versionId))
    throw reportFailure(provider, "invalid-response");
  return parsed.data;
}
export const azureBlobStorageProvider: ProviderPackage = {
  id: provider,
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: `${provider}.objects.list`,
      contractMajor: 1,
      description:
        "Read one XML marker page under a fixed account/container/prefix; projected metadata only, no SAS/copy links",
      requirements,
      options,
      input: z.strictObject({
        marker: z.string().min(1).max(16384).optional(),
        maxResults: z.number().int().min(1).max(1000).default(100),
        versions: z.boolean().default(false),
      }),
      output: z.object({ blobs: z.array(blob).max(1000), nextMarker: z.string().nullable() }),
      example: {},
      errors,
      async run(c) {
        const q = new URLSearchParams({
          restype: "container",
          comp: "list",
          prefix: c.options.prefix,
          maxresults: String(c.input.maxResults),
          ...(c.input.marker ? { marker: c.input.marker } : {}),
          ...(c.input.versions ? { include: "versions" } : {}),
        });
        const response = await c.upstream.request({
          host: host(c.options),
          path: `?${q}`,
          method: "GET",
          headers: headers([
            ["accept", "application/xml"],
            ["accept-encoding", "identity"],
          ]),
        });
        const bytes = await reportBytes(response, provider, 2 * 1024 * 1024);
        const parsed = z
          .object({ blobs: z.array(blob).max(1000), nextMarker: z.string().nullable() })
          .safeParse(parseBlobList(bytes, c.options));
        if (
          !parsed.success ||
          (parsed.data.nextMarker !== null && parsed.data.nextMarker === c.input.marker) ||
          parsed.data.blobs.some((b) => !b.name.startsWith(c.options.prefix))
        )
          throw reportFailure(provider, "invalid-response");
        return parsed.data;
      },
    }),
    defineOperation({
      name: `${provider}.objects.get`,
      contractMajor: 1,
      description:
        "Read selected HEAD properties/version/checksum for one literal blob within the configured prefix",
      requirements,
      options,
      input: file,
      output: blob,
      example: { objectName: "reports/monthly.csv" },
      errors,
      run: (c) => metadata(c, c.input, c.options),
    }),
    defineOperation({
      name: `${provider}.reports.read`,
      contractMajor: 1,
      description:
        "Read a complete bounded UTF8 CSV/JSON report with pinned version/If-Match and operator-selected columns",
      requirements,
      options,
      input: file.extend({ format: z.enum(["csv", "json"]) }),
      output: z.object({ object: blob, table: reportTable, checksumVerified: z.boolean() }),
      example: { objectName: "reports/monthly.csv", format: "csv" },
      errors,
      async run(c) {
        const meta = await metadata(c, c.input, c.options);
        if (
          BigInt(meta.size) > BigInt(c.options.maxBytes) ||
          (meta.contentEncoding && meta.contentEncoding !== "identity")
        )
          throw reportFailure(provider, "report-too-large-or-encoded");
        const q = new URLSearchParams(meta.versionId ? { versionid: meta.versionId } : {});
        const response = await c.upstream.request({
          host: host(c.options),
          path: path(c.input.objectName, c.options) + (q.size ? `?${q}` : ""),
          method: "GET",
          headers: headers([
            ["if-match", meta.etag],
            ["accept-encoding", "identity"],
          ]),
        });
        if (response.status !== 200) await reportBytes(response, provider, c.options.maxBytes);
        const actualEtag = responseHeader(response, "etag", provider),
          actualVersion = responseHeader(response, "x-ms-version-id", provider);
        if (actualEtag !== meta.etag || (meta.versionId && actualVersion !== meta.versionId)) {
          response.body.destroy();
          throw reportFailure(provider, "invalid-response");
        }
        const bytes = await reportBytes(response, provider, c.options.maxBytes);
        if (BigInt(bytes.length) !== BigInt(meta.size)) throw reportFailure(provider);
        return {
          object: meta,
          table: parseObjectReport(bytes, c.input.format, c.options, provider),
          checksumVerified: verifyMd5(bytes, meta.contentMd5, provider),
        };
      },
    }),
  ],
};
