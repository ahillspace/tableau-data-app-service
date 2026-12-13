import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";
import { identityReportingOperations } from "./identity-reporting.ts";

const host = "https://graph.microsoft.com/v1.0";
const origin = "https://graph.microsoft.com";
const empty = z.strictObject({});
const id = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value !== "." && value !== ".." && !/[\r\n\0/\\?#%]/.test(value));
const cursor = z.string().min(1).max(16384).optional();
const encode = (value: string) => encodeURIComponent(value);
const file = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().optional(),
  lastModifiedDateTime: z.string().optional(),
  eTag: z.string().optional(),
  file: z.object({ mimeType: z.string().optional() }).optional(),
  folder: z.object({ childCount: z.number().optional() }).optional(),
  parentReference: z
    .object({ driveId: z.string().optional(), id: z.string().optional() })
    .optional(),
});
const fileSelect = "id,name,size,lastModifiedDateTime,eTag,file,folder,parentReference";
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Microsoft Graph returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}

/** A continuation can only add a paging token to the same operation's fixed resource and projection. */
export function continuation(next: string, path: string, parameters: URLSearchParams) {
  return path + continuationUrl(next, path, parameters).search;
}
function continuationUrl(next: string, path: string, parameters: URLSearchParams) {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw invalidCursor();
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== `/v1.0${path}`
  )
    throw invalidCursor();
  const allowed = new Set([...parameters.keys(), "$skiptoken", "$skip"]);
  for (const [key] of url.searchParams) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) throw invalidCursor();
  }
  for (const [key, value] of parameters)
    if (url.searchParams.get(key) !== value) throw invalidCursor();
  const skip = url.searchParams.get("$skip"),
    skipToken = url.searchParams.get("$skiptoken");
  if (
    (skipToken !== null && skip !== null) ||
    (!skipToken && skip === null) ||
    (skip !== null && !/^\d+$/.test(skip))
  )
    throw invalidCursor();
  return url;
}
function pagePosition(url: URL) {
  const skip = url.searchParams.get("$skip");
  // Normalize only the comparison key; preserve the provider's URL and opaque token.
  return skip === null
    ? `$skiptoken=${url.searchParams.get("$skiptoken")}`
    : `$skip=${skip.replace(/^0+(?=\d)/, "")}`;
}
function invalidCursor() {
  return new ServiceError(
    400,
    "invalid-input",
    "Expected Microsoft Graph pagination for the same v1.0 resource and original query",
    { upstream: "not-sent" },
  );
}
async function read(context: ProviderContext, path: string) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
  );
}
function single<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  path(input: z.output<I>): string;
  example: z.JSONType;
}) {
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
    options: empty,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const parsed = config.output.safeParse(await read(context, config.path(context.input)));
      if (!parsed.success) throw invalid();
      return parsed.data as z.input<O>;
    },
  });
}
function collection<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  item: O;
  path(input: z.output<I>): string;
  parameters(input: z.output<I>): URLSearchParams;
  example: z.JSONType;
}) {
  const output = z.strictObject({
    value: z.array(config.item),
    cursor: z.string().min(1).max(16384).nullable(),
  });
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
    options: empty,
    input: config.input,
    output,
    example: config.example,
    errors,
    async run(context) {
      const path = config.path(context.input),
        parameters = config.parameters(context.input);
      const next = (context.input as { cursor?: string }).cursor;
      const previous = next ? continuationUrl(next, path, parameters) : undefined;
      const target = previous
        ? path + previous.search
        : `${path}${parameters.size ? `?${parameters}` : ""}`;
      const result = z
        .object({
          value: z.array(config.item),
          "@odata.nextLink": z.string().min(1).max(16384).optional(),
        })
        .safeParse(await read(context, target));
      if (!result.success) throw invalid();
      const link = result.data["@odata.nextLink"];
      if (link) {
        try {
          const current = continuationUrl(link, path, parameters);
          if (previous && pagePosition(current) === pagePosition(previous)) throw invalid();
        } catch {
          throw invalid();
        }
      }
      return { value: result.data.value as z.input<O>[], cursor: link ?? null };
    },
  });
}
const driveItem = { driveId: id, itemId: id };
const table = z.object({
  id: z.string(),
  name: z.string(),
  showHeaders: z.boolean().optional(),
  showTotals: z.boolean().optional(),
});
const list = z.object({
  id: z.string(),
  displayName: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
});
const top = z.int().min(1).max(200).default(100);
export const microsoftgraphProvider: ProviderPackage = {
  id: "microsoft-graph",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    ...identityReportingOperations,
    single({
      name: "microsoft-graph.drive.get-self",
      description:
        "Retrieve the connected user's default drive; Graph may provision a licensed user's missing drive",
      input: empty,
      output: z.object({ id: z.string(), name: z.string().optional(), driveType: z.string() }),
      example: {},
      path: () => "/me/drive?$select=id,name,driveType",
    }),
    collection({
      name: "microsoft-graph.files.children",
      description: "Read one page of safe file metadata in an explicit drive folder",
      input: z.strictObject({ driveId: id, itemId: id.default("root"), top, cursor }),
      item: file,
      example: { driveId: "DRIVE_ID", itemId: "root", top: 100 },
      path: (input) =>
        `/drives/${encode(input.driveId)}/${input.itemId === "root" ? "root" : `items/${encode(input.itemId)}`}/children`,
      parameters: (input) => new URLSearchParams({ $select: fileSelect, $top: String(input.top) }),
    }),
    single({
      name: "microsoft-graph.files.get",
      description: "Read safe file metadata without download, preview or thumbnail authorities",
      input: z.strictObject(driveItem),
      output: file,
      example: { driveId: "DRIVE_ID", itemId: "FILE_ID" },
      path: (input) =>
        `/drives/${encode(input.driveId)}/items/${encode(input.itemId)}?${new URLSearchParams({ $select: fileSelect })}`,
    }),
    collection({
      name: "microsoft-graph.excel.tables.list",
      description: "Read one page of named workbook tables with delegated authorization",
      input: z.strictObject({ ...driveItem, top, cursor }),
      item: table,
      example: { driveId: "DRIVE_ID", itemId: "WORKBOOK_ID", top: 100 },
      path: (input) =>
        `/drives/${encode(input.driveId)}/items/${encode(input.itemId)}/workbook/tables`,
      parameters: (input) => new URLSearchParams({ $top: String(input.top) }),
    }),
    collection({
      name: "microsoft-graph.excel.rows.list",
      description:
        "Read one bounded page of Excel table row values; no workbook write or session creation",
      input: z.strictObject({ ...driveItem, tableId: id, top, cursor }),
      item: z.object({ index: z.int().nonnegative(), values: z.array(z.array(z.json())) }),
      example: { driveId: "DRIVE_ID", itemId: "WORKBOOK_ID", tableId: "TABLE_ID", top: 100 },
      path: (input) =>
        `/drives/${encode(input.driveId)}/items/${encode(input.itemId)}/workbook/tables/${encode(input.tableId)}/rows`,
      parameters: (input) => new URLSearchParams({ $top: String(input.top) }),
    }),
    collection({
      name: "microsoft-graph.sharepoint.lists",
      description: "Read one page of SharePoint list metadata for an exact site",
      input: z.strictObject({ siteId: id, top, cursor }),
      item: list,
      example: { siteId: "SITE_ID", top: 100 },
      path: (input) => `/sites/${encode(input.siteId)}/lists`,
      parameters: (input) =>
        new URLSearchParams({
          $select: "id,displayName,name,description",
          $top: String(input.top),
        }),
    }),
    collection({
      name: "microsoft-graph.sharepoint.items",
      description: "Read one page of SharePoint list items including field values",
      input: z.strictObject({ siteId: id, listId: id, top, cursor }),
      item: z.object({ id: z.string(), fields: z.record(z.string(), z.json()).optional() }),
      example: { siteId: "SITE_ID", listId: "LIST_ID", top: 100 },
      path: (input) => `/sites/${encode(input.siteId)}/lists/${encode(input.listId)}/items`,
      parameters: (input) => new URLSearchParams({ $expand: "fields", $top: String(input.top) }),
    }),
  ],
};
