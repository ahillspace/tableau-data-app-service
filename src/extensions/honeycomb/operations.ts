import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const honeycombRegions = {
  us: "https://api.honeycomb.io/1",
  eu: "https://api.eu1.honeycomb.io/1",
} as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const column = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,127}$/);
const calculation = z
  .strictObject({
    op: z.enum(["COUNT", "AVG", "SUM", "MIN", "MAX"]),
    column: column.nullable().optional(),
  })
  .refine(
    (v) => (v.op === "COUNT" ? v.column == null : !!v.column),
    "COUNT has no column; other calculations require one",
  );
const query = z.strictObject({
  id: id.optional(),
  calculations: z.array(calculation).min(1).max(10),
  breakdowns: z.array(column).max(2).default([]),
  time_range: z.number().int().min(60).max(604800),
  limit: z.number().int().min(1).max(1000).default(100),
  granularity: z.number().int().positive().optional(),
  start_time: z.number().int().nonnegative().optional(),
  end_time: z.number().int().nonnegative().optional(),
  filters: z.array(z.never()).max(0).optional(),
  filter_combination: z.enum(["AND", "OR"]).optional(),
  orders: z
    .array(
      z.strictObject({
        op: z.enum(["COUNT", "AVG", "SUM", "MIN", "MAX"]).optional(),
        column: column.nullable().optional(),
        order: z.enum(["ascending", "descending"]),
      }),
    )
    .max(10)
    .optional(),
  havings: z.array(z.never()).max(0).optional(),
  formulas: z.array(z.never()).max(0).optional(),
  calculated_fields: z.array(z.never()).max(0).optional(),
  usage_mode: z.literal(false).optional(),
});
const create = z.strictObject({
  calculations: z.array(calculation).min(1).max(10),
  breakdowns: z.array(column).max(2).default([]),
  time_range: z.number().int().min(60).max(604800).default(3600),
  limit: z.number().int().min(1).max(1000).default(100),
});
const options = z.strictObject({
  region: z.enum(["us", "eu"]).default("us"),
  dataset: id.refine((v) => v !== "__all__", "Bind one dataset, not an environment-wide query"),
  columns: z.array(column).max(100).default([]),
  breakdowns: z.array(column).max(50).default([]),
});
const apiHost = (o: z.output<typeof options>) => honeycombRegions[o.region];
const cell = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const rows = z.array(z.object({ data: z.record(z.string(), cell) })).max(1000);
const wire = z.object({
  id,
  query,
  complete: z.boolean(),
  error: z.string().optional(),
  data: z.object({ results: rows, series: z.array(z.json()).max(0).optional() }).optional(),
});
const output = z.object({
  httpStatus: z.number().int(),
  queryId: id.optional(),
  resultId: id.optional(),
  outcome: z.enum(["specified", "pending", "complete", "failed"]),
  results: rows,
  limitReached: z.boolean(),
  error: z.string().optional(),
});
function verify(raw: unknown, o: z.output<typeof options>) {
  const v = query.safeParse(raw);
  if (
    !v.success ||
    v.data.calculations.some((c) => c.column && !o.columns.includes(c.column)) ||
    v.data.breakdowns.some((b) => !o.breakdowns.includes(b))
  )
    throw new ServiceError(
      400,
      "honeycomb-query-not-allowed",
      "Query must use this operation's bounded aggregate specification and allowlisted business columns",
    );
  return v.data;
}
function operation(kind: "queries.create" | "results.create" | "results.get") {
  return defineOperation({
    name: `honeycomb.${kind}`,
    contractMajor: 1,
    description:
      "Bounded fixed-dataset aggregate query lifecycle; one step per invocation, no automatic rerun or polling.",
    requirements: { authentication: ["static"], connection: true },
    options,
    requiredApiHosts: (options) => [apiHost(options)],
    input:
      kind === "queries.create"
        ? create
        : kind === "results.create"
          ? z.strictObject({ queryId: id })
          : z.strictObject({ resultId: id }),
    output,
    example:
      kind === "queries.create"
        ? { calculations: [{ op: "COUNT" }] }
        : kind === "results.create"
          ? { queryId: "query123" }
          : { resultId: "result123" },
    async run({ upstream, input, options }) {
      const base = `/${kind === "queries.create" ? "queries" : "query_results"}/${encodeURIComponent(options.dataset)}`;
      const host = apiHost(options);
      const request = async (path: string, body?: unknown) => {
        const response = await upstream.request({
          host,
          path,
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { response, raw: await readProviderJson(response, "Honeycomb") };
      };
      if (kind === "queries.create") {
        const spec = verify(create.parse(input), options);
        const { response, raw } = await request(base, spec);
        const parsed = verify(raw, options);
        if (!parsed.id)
          throw new ServiceError(
            502,
            "honeycomb-invalid-response",
            "Honeycomb did not confirm a query ID",
            { upstream: "may-have-been-sent" },
          );
        return {
          httpStatus: response.status,
          queryId: parsed.id,
          outcome: "specified" as const,
          results: [],
          limitReached: false,
        };
      }
      const v = input as { queryId?: string; resultId?: string };
      if (kind === "results.create") {
        const existing = await request(
          `/queries/${encodeURIComponent(options.dataset)}/${v.queryId}`,
        );
        const spec = verify(existing.raw, options);
        if (spec.id !== v.queryId)
          throw new ServiceError(
            502,
            "honeycomb-query-mismatch",
            "Honeycomb returned a different query",
            { upstream: "may-have-been-sent" },
          );
      }
      const { response, raw } = await request(
        kind === "results.get" ? `${base}/${v.resultId}` : base,
        kind === "results.create"
          ? {
              query_id: v.queryId,
              disable_series: true,
              disable_total_by_aggregate: true,
              disable_other_by_aggregate: true,
              limit: 1000,
            }
          : undefined,
      );
      const parsed = wire.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "honeycomb-invalid-response",
          "Honeycomb returned an unexpected query lifecycle envelope",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data;
      verify(r.query, options);
      if (v.resultId && r.id !== v.resultId)
        throw new ServiceError(
          502,
          "honeycomb-result-mismatch",
          "Honeycomb returned a different result",
          { upstream: "may-have-been-sent" },
        );
      if (r.complete && !r.error && !r.data)
        throw new ServiceError(
          502,
          "honeycomb-missing-results",
          "Honeycomb marked a result complete without data or failure",
          { upstream: "may-have-been-sent" },
        );
      if (!r.complete && (r.error || r.data))
        throw new ServiceError(
          502,
          "honeycomb-invalid-response",
          "Honeycomb returned contradictory pending state",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        ...(v.queryId ? { queryId: v.queryId } : {}),
        resultId: r.id,
        outcome: r.error
          ? ("failed" as const)
          : r.complete
            ? ("complete" as const)
            : ("pending" as const),
        results: r.error
          ? []
          : (r.data?.results ?? []).map((row) => ({
              data: Object.fromEntries(
                Object.entries(row.data).filter(
                  ([key]) =>
                    r.query.breakdowns.includes(key) ||
                    r.query.calculations.some(
                      (c) => key === (c.op === "COUNT" ? "COUNT" : `${c.op}(${c.column})`),
                    ),
                ),
              ),
            })),
        limitReached: !!r.data && r.data.results.length >= Math.min(r.query.limit, 1000),
        ...(r.error ? { error: "Honeycomb query execution failed" } : {}),
      };
    },
  });
}
export const honeycombProvider: ProviderPackage = {
  id: "honeycomb",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("queries.create"), operation("results.create"), operation("results.get")],
};
