import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const workspaceOrigin = z
  .string()
  .regex(
    /^https:\/\/(?:[a-z0-9-]+\.cloud\.databricks\.com|adb-[0-9]+\.[0-9]+\.azuredatabricks\.net|[a-z0-9-]+\.[0-9]+\.gcp\.databricks\.com)$/,
  )
  .refine(
    (value) => value !== "https://accounts.cloud.databricks.com",
    "Use a workspace origin, not the account console",
  );
const options = z.strictObject({ workspaceOrigin });
const empty = z.strictObject({});
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const name = z.string().min(1).max(255);
const page = {
  max_results: z.int().min(0).max(1000).default(0),
  page_token: z.string().max(16384).optional(),
};
const column = z.object({
  name: z.string(),
  position: z.int().optional(),
  type_name: z.string().optional(),
  type_text: z.string().optional(),
  type_precision: z.number().optional(),
  type_scale: z.number().optional(),
});
const chunk = z.object({
  chunk_index: z.int().nonnegative().optional(),
  row_offset: z.int().nonnegative().optional(),
  row_count: z.int().nonnegative().optional(),
  next_chunk_index: z.int().nonnegative().optional(),
  data_array: z.array(z.array(z.string().nullable())).optional(),
  external_result: z.boolean(),
});
const statement = z.object({
  statement_id: z.string(),
  status: z.object({
    state: z.string(),
    error: z
      .object({ error_code: z.string().optional(), sql_state: z.string().optional() })
      .optional(),
  }),
  manifest: z
    .object({
      format: z.string().optional(),
      schema: z
        .object({ column_count: z.int().optional(), columns: z.array(column).optional() })
        .optional(),
      total_row_count: z.int().optional(),
      total_chunk_count: z.int().optional(),
      truncated: z.boolean().optional(),
      chunks: z
        .array(
          z.object({
            chunk_index: z.int(),
            row_offset: z.int().optional(),
            row_count: z.int().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  result: chunk.optional(),
});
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
    "Databricks returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function projectChunk(value: unknown) {
  const raw = record(value);
  return raw
    ? {
        ...raw,
        external_result: Array.isArray(raw.external_links) && raw.external_links.length > 0,
      }
    : value;
}
function projectStatement(value: unknown) {
  const raw = record(value);
  return raw && raw.result ? { ...raw, result: projectChunk(raw.result) } : value;
}
function query(input: Record<string, unknown>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input))
    if (value !== undefined) params.set(key, String(value));
  return params.size ? `?${params}` : "";
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(input: z.output<I>): string;
  method?: string;
  body?(input: z.output<I>): unknown;
  project?(value: unknown, input: z.output<I>): unknown;
  cancel?: boolean;
}) {
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { authentication: ["static", "client_credentials"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const body = config.body?.(context.input);
      const response = await context.upstream.request({
        host: context.options.workspaceOrigin,
        path: config.path(context.input),
        method: config.method ?? "GET",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (config.cancel && response.status >= 200 && response.status < 300) {
        response.body.destroy();
        return {
          statement_id: (context.input as { statement_id: string }).statement_id,
          cancel_requested: true,
        } as z.input<O>;
      }
      const raw = await readProviderJson(response);
      const result = config.output.safeParse(
        config.project ? config.project(raw, context.input) : raw,
      );
      if (!result.success) throw invalid();
      return result.data as z.input<O>;
    },
  });
}
export const databricksProvider: ProviderPackage = {
  id: "databricks",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "databricks.warehouses.list",
      description: "List SQL warehouses visible to the connected workspace identity",
      input: empty,
      output: z.object({
        warehouses: z
          .array(
            z.object({
              id: z.string(),
              name: z.string(),
              state: z.string().optional(),
              warehouse_type: z.string().optional(),
            }),
          )
          .optional(),
      }),
      example: {},
      path: () => "/api/2.0/sql/warehouses",
    }),
    operation({
      name: "databricks.catalogs.list",
      description: "Read one paginated Unity Catalog catalog page",
      input: z.strictObject(page),
      output: z.object({
        catalogs: z
          .array(
            z.object({
              name: z.string(),
              comment: z.string().optional(),
              catalog_type: z.string().optional(),
            }),
          )
          .optional(),
        next_page_token: z.string().optional(),
      }),
      example: { max_results: 0 },
      path: (input) => `/api/2.1/unity-catalog/catalogs${query(input)}`,
    }),
    operation({
      name: "databricks.schemas.list",
      description: "Read one paginated Unity Catalog schema page for a catalog",
      input: z.strictObject({ ...page, catalog_name: name }),
      output: z.object({
        schemas: z
          .array(
            z.object({
              name: z.string(),
              catalog_name: z.string().optional(),
              full_name: z.string().optional(),
              comment: z.string().optional(),
            }),
          )
          .optional(),
        next_page_token: z.string().optional(),
      }),
      example: { catalog_name: "main", max_results: 0 },
      path: (input) => `/api/2.1/unity-catalog/schemas${query(input)}`,
    }),
    operation({
      name: "databricks.tables.list",
      description: "Read one paginated Unity Catalog table page with column metadata",
      input: z.strictObject({
        ...page,
        max_results: z.int().min(0).max(50).default(0),
        catalog_name: name,
        schema_name: name,
      }),
      output: z.object({
        tables: z
          .array(
            z.object({
              name: z.string(),
              catalog_name: z.string().optional(),
              schema_name: z.string().optional(),
              full_name: z.string().optional(),
              table_type: z.string().optional(),
              columns: z.array(column).optional(),
              comment: z.string().optional(),
            }),
          )
          .optional(),
        next_page_token: z.string().optional(),
      }),
      example: { catalog_name: "main", schema_name: "default", max_results: 0 },
      path: (input) => `/api/2.1/unity-catalog/tables${query(input)}`,
    }),
    operation({
      name: "databricks.statements.execute",
      description:
        "Submit one parameterized SQL statement asynchronously with explicit inline JSON results; SQL may mutate data",
      method: "POST",
      input: z.strictObject({
        warehouse_id: identifier,
        statement: z.string().min(1).max(100000),
        catalog: name.optional(),
        schema: name.optional(),
        parameters: z
          .array(
            z.strictObject({
              name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,254}$/),
              value: z.string().nullable(),
              type: z.string().min(1).max(128).optional(),
            }),
          )
          .max(1000)
          .optional(),
        row_limit: z.int().positive().max(10000).default(1000),
      }),
      output: statement,
      example: {
        warehouse_id: "WAREHOUSE_ID",
        statement: "SELECT :region AS region",
        parameters: [{ name: "region", value: "North", type: "STRING" }],
        row_limit: 1000,
      },
      path: () => "/api/2.0/sql/statements",
      body: (input) => ({
        ...input,
        wait_timeout: "0s",
        disposition: "INLINE",
        format: "JSON_ARRAY",
        byte_limit: 4 * 1024 * 1024,
      }),
      project: projectStatement,
    }),
    operation({
      name: "databricks.statements.get",
      description: "Read one SQL statement status, manifest and first inline chunk without polling",
      input: z.strictObject({ statement_id: identifier }),
      output: statement,
      example: { statement_id: "STATEMENT_ID" },
      path: (input) => `/api/2.0/sql/statements/${input.statement_id}`,
      project: projectStatement,
    }),
    operation({
      name: "databricks.statements.chunk",
      description:
        "Read one inline JSON result chunk by statement ID and numeric index; never follow result links",
      input: z.strictObject({ statement_id: identifier, chunk_index: z.int().nonnegative() }),
      output: z.strictObject({ statement_id: z.string(), chunk: chunk }),
      example: { statement_id: "STATEMENT_ID", chunk_index: 1 },
      path: (input) =>
        `/api/2.0/sql/statements/${input.statement_id}/result/chunks/${input.chunk_index}`,
      project: (value, input) => ({ statement_id: input.statement_id, chunk: projectChunk(value) }),
    }),
    operation({
      name: "databricks.statements.cancel",
      description:
        "Request cancellation of a SQL statement; acknowledgment is not a confirmed terminal state",
      method: "POST",
      input: z.strictObject({ statement_id: identifier }),
      output: z.strictObject({ statement_id: z.string(), cancel_requested: z.literal(true) }),
      example: { statement_id: "STATEMENT_ID" },
      path: (input) => `/api/2.0/sql/statements/${input.statement_id}/cancel`,
      cancel: true,
    }),
  ],
};
