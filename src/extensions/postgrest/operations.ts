import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const offsetRange = z.number().int().min(0).max(1000000);
const identifier = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/)
  .refine((v) => !["constructor", "prototype", "__proto__"].includes(v));
const base = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !u.hostname.includes("*") &&
      u.href.replace(/\/$/, "") === v &&
      /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}, "Use an exact HTTPS API base without credentials, query, wildcard or trailing slash");
const binding = z.strictObject({
  schema: identifier,
  table: identifier,
  columns: z.array(identifier).min(1).max(100),
});
const options = z
  .strictObject({ apiBase: base, tables: z.array(binding).min(1).max(50) })
  .refine(
    (v) => new Set(v.tables.map((t) => `${t.schema}.${t.table}`)).size === v.tables.length,
    "Schema/table bindings must be unique",
  );
const reservedParameters = new Set([
  "select",
  "columns",
  "on_conflict",
  "order",
  "limit",
  "offset",
  "and",
  "or",
]);
const scalar = z.union([
  z.string().max(4096),
  z
    .number()
    .finite()
    .refine(
      (value) => !Number.isInteger(value) || Number.isSafeInteger(value),
      "Use a string for integers outside the safe numeric range",
    ),
  z.boolean(),
]);
const filter = z.discriminatedUnion("operator", [
  z.strictObject({
    column: identifier,
    operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike"]),
    value: scalar,
  }),
  z.strictObject({
    column: identifier,
    operator: z.literal("is"),
    value: z.enum(["null", "true", "false", "unknown"]),
  }),
  z.strictObject({
    column: identifier,
    operator: z.literal("in"),
    value: z.array(scalar).min(1).max(100),
  }),
]);
const common = {
  schema: identifier,
  table: identifier,
  filters: z.array(filter).max(30).default([]),
  count: z.enum(["none", "exact", "planned", "estimated"]).default("none"),
};
const listInput = z.strictObject({
  ...common,
  columns: z.array(identifier).min(1).max(100),
  order: z
    .array(
      z.strictObject({
        column: identifier,
        direction: z.enum(["asc", "desc"]).default("asc"),
        nulls: z.enum(["first", "last"]).optional(),
      }),
    )
    .min(1)
    .max(10),
  limit: z.number().int().min(1).max(1000).default(100),
  offset: offsetRange.default(0),
});
const countInput = z.strictObject({
  ...common,
  count: z.enum(["exact", "planned", "estimated"]).default("exact"),
});
const range = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
const countMetadata = {
  contentRange: z.string().nullable(),
  returnedRange: range.nullable(),
  total: z.string().regex(/^\d+$/).nullable(),
  countKind: z.enum(["exact", "planned", "estimated", "unconfirmed"]).nullable(),
};
const invalid = (message: string) =>
  new ServiceError(502, "postgrest-invalid-response", message, { upstream: "may-have-been-sent" });
function metadata(headers: [string, string][]): z.input<z.ZodObject<typeof countMetadata>> {
  const raw = headers.find(([k]) => k.toLowerCase() === "content-range")?.[1] ?? null;
  const applied = headers
    .filter(([k]) => k.toLowerCase() === "preference-applied")
    .map(([, v]) => v)
    .join(",");
  const kind = /(?:^|[,;]\s*)count=(exact|planned|estimated)(?:[,;]|$)/.exec(applied)?.[1] as
    | "exact"
    | "planned"
    | "estimated"
    | undefined;
  if (raw === null)
    return { contentRange: null, returnedRange: null, total: null, countKind: null };
  const match = /^(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(raw);
  if (!match) throw invalid("PostgREST returned an invalid Content-Range");
  const total = match[3] === "*" ? null : match[3]!;
  let returnedRange: null | { start: number; end: number } = null;
  if (match[1] !== undefined) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start)
      throw invalid("PostgREST returned an invalid row range");
    returnedRange = { start, end };
  }
  return {
    contentRange: raw,
    returnedRange,
    total,
    countKind: total === null ? null : (kind ?? "unconfirmed"),
  };
}
function listElement(v: z.output<typeof scalar>) {
  return typeof v === "string" ? `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : String(v);
}
function prepare(
  input: z.output<typeof countInput> | z.output<typeof listInput>,
  config: z.output<typeof options>,
) {
  const table = config.tables.find((v) => v.schema === input.schema && v.table === input.table);
  if (!table)
    throw new ServiceError(
      400,
      "postgrest-binding-denied",
      "Schema/table is outside the operation allowlist",
    );
  const allowed = new Set(table.columns);
  const requested = [
    ...input.filters.map((v) => v.column),
    ...("columns" in input ? input.columns : []),
    ...("order" in input ? input.order.map((v) => v.column) : []),
  ];
  if (requested.some((c) => !allowed.has(c)))
    throw new ServiceError(
      400,
      "postgrest-column-denied",
      "A requested column is outside the operation allowlist",
    );
  const query = new URLSearchParams({
    select: "columns" in input ? input.columns.join(",") : table.columns[0]!,
  });
  for (const f of input.filters)
    query.append(
      reservedParameters.has(f.column) ? `"${f.column}"` : f.column,
      `${f.operator}.${f.operator === "in" ? `(${f.value.map(listElement).join(",")})` : f.value}`,
    );
  if ("order" in input) {
    query.set(
      "order",
      input.order
        .map((v) => `${v.column}.${v.direction}${v.nulls ? `.nulls${v.nulls}` : ""}`)
        .join(","),
    );
    query.set("limit", String(input.limit));
    query.set("offset", String(input.offset));
  } else query.set("limit", "0");
  if (query.toString().length > 20000)
    throw new ServiceError(
      400,
      "postgrest-query-too-large",
      "The encoded query exceeds the named operation bound",
    );
  return {
    path: `/${encodeURIComponent(input.table)}?${query}`,
    headers: [
      ["accept", "application/json"],
      ["Accept-Profile", input.schema],
      ...(input.count === "none" ? [] : [["Prefer", `count=${input.count}`]]),
    ] as [string, string][],
  };
}
export const postgrestProvider: ProviderPackage = {
  id: "postgrest",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "postgrest.rows.list",
      contractMajor: 1,
      description:
        "Read one projected, ordered page from explicitly allowed schemas/tables/columns, preserving native range and count precision.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: listInput,
      output: z.object({
        httpStatus: z.number().int(),
        rows: z.array(z.record(z.string(), z.json())),
        ...countMetadata,
        nextOffset: z.number().int().nullable(),
        limitReached: z.boolean(),
        hasMore: z.boolean().nullable(),
      }),
      example: {
        schema: "public",
        table: "sales",
        columns: ["id", "amount"],
        order: [{ column: "id", direction: "asc" }],
      },
      async run({ upstream, input, options }) {
        const req = prepare(input, options);
        const response = await upstream.request({ method: "GET", host: options.apiBase, ...req });
        const body = await readProviderJson(response, "PostgREST", {
          preserveUnsafeIntegers: true,
        });
        const parsed = z.array(z.record(z.string(), z.json())).max(input.limit).safeParse(body);
        if (!parsed.success) throw invalid("PostgREST returned an unexpected row page");
        const meta = metadata(response.headers);
        if (
          meta.returnedRange &&
          (meta.returnedRange.start !== input.offset ||
            meta.returnedRange.end - meta.returnedRange.start + 1 !== parsed.data.length)
        )
          throw invalid("PostgREST row page does not match its range");
        if (meta.contentRange !== null && meta.returnedRange === null && parsed.data.length > 0)
          throw invalid("PostgREST returned rows without a matching range");
        const selected = new Set(input.columns);
        const rows = parsed.data.map((row) =>
          Object.fromEntries(Object.entries(row).filter(([k]) => selected.has(k))),
        );
        const next = meta.returnedRange ? meta.returnedRange.end + 1 : null;
        const hasMore =
          meta.countKind === "exact" && meta.total !== null
            ? BigInt(next ?? input.offset) < BigInt(meta.total)
            : null;
        const continuation = numericContinuation(
          rows.length > 0 && hasMore !== false ? next : null,
          offsetRange,
        );
        return {
          httpStatus: response.status,
          rows,
          ...meta,
          nextOffset: continuation.cursor,
          limitReached: continuation.limitReached,
          hasMore,
        };
      },
    }),
    defineOperation({
      name: "postgrest.rows.count",
      contractMajor: 1,
      description:
        "Count filtered visible rows with HEAD; distinguish exact/planned/estimated totals and return no row payload.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: countInput,
      output: z.object({ httpStatus: z.number().int(), ...countMetadata }),
      example: { schema: "public", table: "sales", count: "exact" },
      async run({ upstream, input, options }) {
        const req = prepare(input, options);
        const response = await upstream.request({ method: "HEAD", host: options.apiBase, ...req });
        if (response.status < 200 || response.status >= 300)
          await readProviderJson(response, "PostgREST");
        response.body.destroy();
        return { httpStatus: response.status, ...metadata(response.headers) };
      },
    }),
  ],
};
