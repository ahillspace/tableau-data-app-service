import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderBytes, readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const name = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9_]*$/);
const reportName = name.refine(
  (value) => /^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(value),
  "Bind a publisher-prefixed custom reporting table, not a standard contact/user table",
);
const options = z.strictObject({
  environmentOrigin: z.url({ abort: true }).refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.origin === value &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^[a-z0-9][a-z0-9-]*\.crm\d*\.dynamics\.com$/.test(url.hostname)
    );
  }, "Use the exact commercial Dataverse environment origin"),
});
const tableOptions = options.extend({ entitySetName: reportName });
const column = z.strictObject({ name, kind: z.enum(["string", "decimal", "integer", "boolean"]) });
const rowOptions = tableOptions
  .extend({
    primaryId: name,
    columns: z.array(column).min(1).max(50),
    pageSize: z.int().min(1).max(1000).default(100),
  })
  .refine(
    (value) =>
      new Set(value.columns.map((c) => c.name)).size === value.columns.length &&
      value.columns.some((c) => c.name === value.primaryId && c.kind === "string"),
    "Select unique columns including the primary UUID column as string",
  );
const decimal = z
  .string()
  .max(128)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
// Preserve the JSON type until the declared numeric column accepts its exact source text.
class NumericToken {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}
const numericText = z.union([
  z.string(),
  z.instanceof(NumericToken).transform((value) => value.source),
]);
const wireDecimal = numericText.pipe(decimal);
const columnSchemas = {
  decimal: wireDecimal,
  integer: numericText.pipe(z.string().regex(/^-?\d+$/)),
  boolean: z.boolean(),
  string: z.string(),
};
const primaryId = z.guid();
const scalar = z.union([z.string(), z.boolean(), z.null()]);
const requirements = {
  authentication: ["client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const headers: [string, string][] = [
  ["accept", "application/json"],
  ["OData-MaxVersion", "4.0"],
  ["OData-Version", "4.0"],
];
const errors = [
  "dataverse-http-error",
  "dataverse-rate-limited",
  "dataverse-invalid-response",
  "dataverse-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "dataverse-invalid-response",
    "Dataverse returned invalid or out-of-bound report data",
    { upstream: "may-have-been-sent" },
  );
}
async function response(
  context: ProviderContext,
  environmentOrigin: string,
  path: string,
  pageSize?: number,
) {
  return context.upstream.request({
    host: `${environmentOrigin}/api/data/v9.2`,
    path,
    method: "GET",
    headers: [
      ...headers,
      ...(pageSize ? [["prefer", `odata.maxpagesize=${pageSize}`] as [string, string]] : []),
    ],
  });
}
async function exact(
  context: ProviderContext,
  environmentOrigin: string,
  path: string,
  pageSize?: number,
): Promise<unknown> {
  const bytes = await readProviderBytes(
    await response(context, environmentOrigin, path, pageSize),
    "Dataverse",
  );
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      (_key: string, value: unknown, source?: { source?: string }) => {
        if (typeof value !== "number") return value;
        if (typeof source?.source !== "string") throw Error();
        return new NumericToken(source.source);
      },
    );
  } catch {
    throw invalid();
  }
}
function nextPath(next: string, origin: string, path: string, parameters: URLSearchParams) {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== `/api/data/v9.2${path}` ||
    [...url.searchParams.keys()].some(
      (key) =>
        ![...parameters.keys(), "$skiptoken"].includes(key) ||
        url.searchParams.getAll(key).length !== 1,
    ) ||
    !url.searchParams.get("$skiptoken")
  )
    throw invalid();
  for (const [key, value] of parameters) if (url.searchParams.get(key) !== value) throw invalid();
  return path + url.search;
}
const table = z.object({
  MetadataId: z.string(),
  LogicalName: z.string(),
  SchemaName: z.string().optional(),
  EntitySetName: z.string().nullable().optional(),
  PrimaryIdAttribute: z.string().optional(),
  IsCustomEntity: z.boolean().optional(),
});
const attribute = z.object({
  MetadataId: z.string(),
  LogicalName: z.string(),
  SchemaName: z.string().optional(),
  AttributeType: z.string().nullable().optional(),
  IsPrimaryId: z.boolean().optional(),
  IsValidForRead: z.boolean().nullable().optional(),
});
export const microsoftDataverseProvider: ProviderPackage = {
  id: "microsoft-dataverse",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "microsoft-dataverse.tables.list",
      contractMajor: 1,
      description: "Read a bounded table definition catalog without business/contact records",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({ value: z.array(table).max(10000) }),
      example: {},
      errors,
      async run(context) {
        const parsed = z
          .object({ value: z.array(table).max(10000) })
          .safeParse(
            await readProviderJson(
              await response(
                context,
                context.options.environmentOrigin,
                "/EntityDefinitions?$select=MetadataId,LogicalName,SchemaName,EntitySetName,PrimaryIdAttribute,IsCustomEntity",
              ),
              "Dataverse",
            ),
          );
        if (!parsed.success) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "microsoft-dataverse.columns.list",
      contractMajor: 1,
      description:
        "Read column logical names/types/readability from one operator-bound table definition",
      requirements,
      options: options.extend({ logicalName: name }),
      input: z.strictObject({}),
      output: z.object({ value: z.array(attribute).max(1000) }),
      example: {},
      errors,
      async run(context) {
        const parsed = z
          .object({ value: z.array(attribute).max(1000) })
          .safeParse(
            await readProviderJson(
              await response(
                context,
                context.options.environmentOrigin,
                `/EntityDefinitions(LogicalName='${context.options.logicalName}')/Attributes?$select=MetadataId,LogicalName,SchemaName,AttributeType,IsPrimaryId,IsValidForRead`,
              ),
              "Dataverse",
            ),
          );
        if (!parsed.success) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "microsoft-dataverse.rows.list",
      contractMajor: 1,
      description:
        "Read one typed, precision-preserving custom reporting-table page with fixed column and stable primary-ID projection",
      requirements,
      options: rowOptions,
      input: z.strictObject({ cursor: z.string().min(1).max(32768).optional() }),
      output: z.object({
        value: z.array(z.record(z.string(), scalar)).max(1000),
        next: z.string().nullable(),
      }),
      example: {},
      errors,
      async run(context) {
        const options = context.options,
          path = `/${options.entitySetName}`,
          parameters = new URLSearchParams({
            $select: options.columns.map((c) => c.name).join(","),
            $orderby: `${options.primaryId} asc`,
          });
        const target = context.input.cursor
          ? nextPath(context.input.cursor, options.environmentOrigin, path, parameters)
          : `${path}?${parameters}`;
        const parsed = z
          .object({
            value: z.array(z.record(z.string(), z.unknown())).max(options.pageSize),
            "@odata.nextLink": z.string().optional(),
          })
          .safeParse(await exact(context, options.environmentOrigin, target, options.pageSize));
        if (!parsed.success) throw invalid();
        const value = parsed.data.value.map((row) =>
          Object.fromEntries(
            options.columns.map((column) => {
              if (!Object.hasOwn(row, column.name)) throw invalid();
              const value = row[column.name];
              if (value === null) {
                if (column.name === options.primaryId) throw invalid();
                return [column.name, null];
              }
              const parsed = columnSchemas[column.kind].safeParse(value);
              if (!parsed.success) throw invalid();
              if (column.name === options.primaryId && !primaryId.safeParse(parsed.data).success)
                throw invalid();
              return [column.name, parsed.data];
            }),
          ),
        );
        const next = parsed.data["@odata.nextLink"] ?? null;
        if (next) {
          nextPath(next, options.environmentOrigin, path, parameters);
          if (next === context.input.cursor) throw invalid();
        }
        return { value, next };
      },
    }),
    defineOperation({
      name: "microsoft-dataverse.rows.aggregate",
      contractMajor: 1,
      description:
        "Execute one fixed numeric reporting-column aggregate; Dataverse aggregate row limits remain enforced upstream",
      requirements,
      options: tableOptions.extend({
        column: name,
        method: z.enum(["sum", "average", "min", "max"]),
      }),
      input: z.strictObject({}),
      output: z.object({ column: z.string(), method: z.string(), result: decimal.nullable() }),
      example: {},
      errors,
      async run(context) {
        const options = context.options,
          query = new URLSearchParams({
            $apply: `aggregate(${options.column} with ${options.method} as report_result)`,
          });
        const parsed = z
          .object({ value: z.array(z.object({ report_result: wireDecimal.nullable() })).length(1) })
          .safeParse(
            await exact(context, options.environmentOrigin, `/${options.entitySetName}?${query}`),
          );
        if (!parsed.success) throw invalid();
        return {
          column: options.column,
          method: options.method,
          result: parsed.data.value[0]!.report_result,
        };
      },
    }),
  ],
};
