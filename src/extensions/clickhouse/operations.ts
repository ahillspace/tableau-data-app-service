import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const origin = z.string().regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/);
const base = { apiOrigin: origin, database: z.string().min(1).max(200) };
const options = z.strictObject(base);
const parameter = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/);
const queryOptions = z.strictObject({
  ...base,
  query: z
    .string()
    .min(1)
    .max(50000)
    .regex(/^\s*(?:SELECT|WITH)\b/i),
  rowLimit: z.int().min(1).max(10000).default(1000),
  timeoutSeconds: z.int().min(1).max(60).default(30),
});
const input = z.strictObject({
  queryId: z.uuid().optional(),
  parameters: z.record(parameter, z.string().max(10000)).default({}),
});
const empty = z.strictObject({});
const row = z.record(z.string(), z.json());
const result = z.object({
  meta: z.array(z.object({ name: z.string(), type: z.string() })),
  data: z.array(row),
  rows: z.int().nonnegative(),
  rows_before_limit_at_least: z.int().nonnegative().optional(),
  statistics: z
    .object({
      elapsed: z.number(),
      rows_read: z.number().nonnegative(),
      bytes_read: z.number().nonnegative(),
    })
    .optional(),
  exception: z.string().optional(),
});
const output = z.strictObject({
  queryId: z.uuid(),
  outcome: z.enum(["success", "error"]),
  exceptionCode: z.int().nonnegative().nullable(),
  result: result.omit({ exception: true }).nullable(),
});
const queries = {
  databases: "SELECT name, engine FROM system.databases ORDER BY name",
  tables:
    "SELECT database, name, engine, total_rows, total_bytes FROM system.tables WHERE database = {database:String} ORDER BY name",
  columns:
    "SELECT database, table, name, type, position, default_kind, comment FROM system.columns WHERE database = {database:String} AND table = {table:String} ORDER BY position",
};
// HTTP query parameters use ClickHouse's escaped text format before URL encoding.
function escapeParameter(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\0/g, "\\0")
    .replace(/[\b]/g, "\\b")
    .replace(/\f/g, "\\f")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}
function operation<I extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  options: W;
  example: z.JSONType;
  query(
    i: z.output<I>,
    o: z.output<W>,
  ): {
    sql: string;
    params: Record<string, string>;
    limit: number;
    timeout: number;
    queryId: string;
  };
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    input: c.input,
    options: c.options,
    output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const q = c.query(context.input, context.options);
      const o = context.options as { apiOrigin: string; database: string };
      const params = new URLSearchParams({
        database: o.database,
        query_id: q.queryId,
        readonly: "1",
        max_execution_time: String(q.timeout),
        max_result_rows: String(q.limit),
        max_result_bytes: "4194304",
        result_overflow_mode: "throw",
        wait_end_of_query: "1",
        buffer_size: "4194304",
        default_format: "JSON",
        output_format_json_quote_64bit_integers: "1",
      });
      for (const [k, v] of Object.entries(q.params)) params.set(`param_${k}`, escapeParameter(v));
      const response = await context.upstream.request({
        host: o.apiOrigin,
        path: `/?${params}`,
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "text/plain; charset=utf-8"],
        ],
        body: q.sql,
      });
      const errorHeader = response.headers.find(
        ([k]) => k.toLowerCase() === "x-clickhouse-exception-code",
      )?.[1];
      const code = errorHeader && /^\d{1,8}$/.test(errorHeader) ? Number(errorHeader) : null;
      const value = await readProviderJson(response);
      const parsed = result.safeParse(value);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "ClickHouse returned an invalid query result",
          { upstream: "may-have-been-sent" },
        );
      const failed = !!parsed.data.exception || (code !== null && code !== 0);
      const { exception: _, ...data } = parsed.data;
      if (data.rows !== data.data.length || data.data.length > q.limit)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "ClickHouse returned an inconsistent result bound",
          { upstream: "may-have-been-sent" },
        );
      return {
        queryId: q.queryId,
        outcome: failed ? ("error" as const) : ("success" as const),
        exceptionCode: code,
        result: data,
      };
    },
  });
}
export const clickhouseProvider: ProviderPackage = {
  id: "clickhouse",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "clickhouse.databases.list",
      description: "Discover database names visible to the configured database user.",
      input: empty,
      options,
      example: {},
      query: () => ({
        sql: queries.databases,
        params: {},
        limit: 1000,
        timeout: 30,
        queryId: randomUUID(),
      }),
    }),
    operation({
      name: "clickhouse.tables.list",
      description:
        "Discover one configured database's table metadata, with no DDL or secret paths.",
      input: empty,
      options,
      example: {},
      query: (_, o) => ({
        sql: queries.tables,
        params: { database: o.database },
        limit: 1000,
        timeout: 30,
        queryId: randomUUID(),
      }),
    }),
    operation({
      name: "clickhouse.columns.list",
      description: "Describe one table's column names and ClickHouse types.",
      input: z.strictObject({ table: z.string().min(1).max(200) }),
      options,
      example: { table: "orders" },
      query: (i, o) => ({
        sql: queries.columns,
        params: { database: o.database, table: i.table },
        limit: 1000,
        timeout: 30,
        queryId: randomUUID(),
      }),
    }),
    operation({
      name: "clickhouse.query",
      description:
        "Execute an operator-bound SELECT template with typed ClickHouse parameter placeholders and read-only server settings.",
      input,
      options: queryOptions,
      example: { parameters: { region: "West" } },
      query: (i, o) => ({
        sql: o.query,
        params: i.parameters,
        limit: o.rowLimit,
        timeout: o.timeoutSeconds,
        queryId: i.queryId ?? randomUUID(),
      }),
    }),
  ],
};
