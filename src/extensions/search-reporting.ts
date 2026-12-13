import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
import { readProviderJson } from "./http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "./provider.ts";

const origin = z.string().refine((value) => {
  try {
    const u = new URL(value);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname === "/" &&
      u.origin === value &&
      !u.hostname.includes("*")
    );
  } catch {
    return false;
  }
}, "Use one exact HTTPS cluster origin without credentials, path or wildcard");
const index = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,254}$/)
  .refine((v) => v !== "_all", "Specify one concrete index or alias");
const field = z
  .string()
  .regex(/^[A-Za-z@][A-Za-z0-9_.@-]{0,255}$/)
  .refine(
    (v) => !v.split(".").some((p) => p === "__proto__" || p === "constructor" || p === "prototype"),
    "Invalid field",
  );
const scalar = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
const cursorScalar = z.union([
  z.string().max(4096),
  z
    .number()
    .finite()
    .refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
  z.null(),
]);
const filter = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("term"), field, value: scalar }),
  z.strictObject({ kind: z.literal("terms"), field, values: z.array(scalar).min(1).max(100) }),
  z
    .strictObject({
      kind: z.literal("range"),
      field,
      gte: z.union([z.string().max(256), z.number().finite()]).optional(),
      gt: z.union([z.string().max(256), z.number().finite()]).optional(),
      lte: z.union([z.string().max(256), z.number().finite()]).optional(),
      lt: z.union([z.string().max(256), z.number().finite()]).optional(),
    })
    .refine(
      (v) => v.gte !== undefined || v.gt !== undefined || v.lte !== undefined || v.lt !== undefined,
      "Range needs a bound",
    )
    .refine(
      (v) => v.gt === undefined || v.gte === undefined,
      "Range accepts only one lower bound, gt or gte",
    )
    .refine(
      (v) => v.lt === undefined || v.lte === undefined,
      "Range accepts only one upper bound, lt or lte",
    ),
  z.strictObject({ kind: z.literal("exists"), field }),
]);
const filters = z.array(filter).max(30).default([]);
const sort = z
  .array(z.strictObject({ field, order: z.enum(["asc", "desc"]) }))
  .min(1)
  .max(5);
const common = {
  filters,
  timeoutMs: z.number().int().min(100).max(30000).default(10000),
  allowPartialResults: z.boolean().default(true),
};
const searchInput = z
  .strictObject({
    ...common,
    size: z.number().int().min(1).max(500).default(100),
    fields: z.array(field).max(30).default([]),
    sort: sort.optional(),
    searchAfter: z.array(cursorScalar).min(1).max(5).optional(),
    trackTotalHits: z.union([z.boolean(), z.number().int().min(1).max(100000)]).default(10000),
  })
  .refine(
    (v) =>
      v.searchAfter === undefined ||
      (v.sort !== undefined && v.sort.length === v.searchAfter.length),
    "searchAfter requires a same-length sort",
  );
const metric = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  kind: z.enum(["sum", "avg", "min", "max", "value_count"]),
  field,
});
const aggregationInput = z
  .strictObject({
    ...common,
    metrics: z.array(metric).min(1).max(10),
    bucket: z
      .discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("terms"),
          field,
          size: z.number().int().min(1).max(100).default(20),
        }),
        z.strictObject({
          kind: z.literal("date_histogram"),
          field,
          calendarInterval: z.enum(["day", "week", "month", "quarter", "year"]),
          timeZone: z.string().min(1).max(100).default("UTC"),
          start: z.iso.datetime({ offset: true }),
          end: z.iso.datetime({ offset: true }),
        }),
      ])
      .optional(),
  })
  .refine(
    (v) =>
      v.bucket?.kind !== "date_histogram" ||
      (Date.parse(v.bucket.end) > Date.parse(v.bucket.start) &&
        Date.parse(v.bucket.end) - Date.parse(v.bucket.start) <= 90 * 86400000),
    "Histogram requires an ordered range of at most 90 days",
  )
  .refine(
    (v) => new Set(v.metrics.map((m) => m.name)).size === v.metrics.length,
    "Metric names must be unique",
  )
  .refine(
    (v) => {
      if (!v.bucket) return true;
      const reserved = ["key", "key_as_string", "doc_count"];
      if (v.bucket.kind === "terms") reserved.push("doc_count_error_upper_bound");
      return v.metrics.every((m) => !reserved.includes(m.name));
    },
    { message: "Metric names must not replace native bucket fields", path: ["metrics"] },
  );
const fieldInput = z.strictObject({
  fields: z.array(field).min(1).max(100),
  includeUnmapped: z.boolean().default(false),
});
const shards = z.object({
  total: z.number().int().nonnegative(),
  successful: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative(),
  failures: z
    .array(
      z.object({
        shard: z.number().int().optional(),
        index: z.string().optional(),
        reason: z
          .object({
            type: z
              .string()
              .regex(/^[A-Za-z0-9_]{1,128}$/)
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});
const total = z.object({ value: z.number().int().nonnegative(), relation: z.enum(["eq", "gte"]) });
const hit = z.object({
  _index: z.string(),
  _id: z.string(),
  _score: z.number().finite().nullable().optional(),
  fields: z.record(z.string(), z.json()).optional(),
  sort: z.array(cursorScalar).optional(),
});
const searchEnvelope = z.object({
  took: z.number().nonnegative(),
  timed_out: z.boolean(),
  terminated_early: z.boolean().optional(),
  _shards: shards,
  hits: z.object({
    total: total.optional(),
    max_score: z.number().finite().nullable().optional(),
    hits: z.array(hit),
  }),
  aggregations: z.record(z.string(), z.json()).optional(),
});
const termsAggregations = z.object({
  buckets: z.object({
    buckets: z.array(z.object({ key: z.json().refine((value) => !hasUnsafeInteger(value)) })),
  }),
});
const capabilities = z.object({
  indices: z.array(z.string()),
  fields: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        type: z.string().optional(),
        searchable: z.boolean(),
        aggregatable: z.boolean(),
        metadata_field: z.boolean().optional(),
        indices: z.array(z.string()).optional(),
        non_searchable_indices: z.array(z.string()).optional(),
        non_aggregatable_indices: z.array(z.string()).optional(),
      }),
    ),
  ),
  _shards: shards.optional(),
});
const elasticsearchCapabilities = capabilities.extend({
  failed_indices: z.number().int().nonnegative().optional(),
  failures: z
    .array(
      z.object({
        indices: z.array(z.string()),
        failure: z.object({
          error: z.object({
            type: z
              .string()
              .regex(/^[A-Za-z0-9_]{1,128}$/)
              .optional(),
          }),
        }),
      }),
    )
    .optional(),
});
function query(input: z.output<typeof filters>) {
  return input.length === 0
    ? { match_all: {} }
    : {
        bool: {
          filter: input.map((v) => {
            if (v.kind === "exists") return { exists: { field: v.field } };
            if (v.kind === "term") return { term: { [v.field]: v.value } };
            if (v.kind === "terms") return { terms: { [v.field]: v.values } };
            const { kind: _kind, field, ...bounds } = v;
            return { range: { [field]: bounds } };
          }),
        },
      };
}

function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (value !== null && typeof value === "object")
    return Object.values(value).some(hasUnsafeInteger);
  return false;
}

/** Common supported REST subset only; each provider keeps its own package, credentials and official availability documentation. */
export function createIndexReportingProvider(
  product: "Elasticsearch" | "OpenSearch",
): ProviderPackage {
  const namespace = product.toLowerCase();
  const fieldCapabilities: z.ZodType<z.output<typeof elasticsearchCapabilities>> =
    product === "Elasticsearch" ? elasticsearchCapabilities : capabilities;
  const options = z.strictObject({ clusterOrigin: origin, index });
  const failure = (message: string) =>
    new ServiceError(502, `${namespace}-invalid-response`, message, {
      upstream: "may-have-been-sent",
    });
  const errors = [
    `${namespace}-http-error`,
    `${namespace}-rate-limited`,
    `${namespace}-invalid-response`,
    `${namespace}-response-too-large`,
  ];
  function searchOperation(aggregate: boolean) {
    const input = aggregate ? aggregationInput : searchInput;
    return defineOperation({
      name: `${namespace}.${aggregate ? "aggregations.query" : "search"}`,
      contractMajor: 1,
      exactInputIntegers: true,
      description: aggregate
        ? "Read bounded metric and optional bucket aggregations without scripts or raw query DSL; preserve native approximation metadata."
        : "Read selected doc-value fields and metadata from one search page, preserving total-hit relation, timeout and shard-failure signals.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input,
      output: z.object({
        httpStatus: z.number().int(),
        outcome: z.enum(["success", "partial"]),
        result: searchEnvelope,
        nextSearchAfter: z.array(cursorScalar).nullable(),
      }),
      example: aggregate
        ? { metrics: [{ name: "amount_total", kind: "sum", field: "amount" }], filters: [] }
        : { fields: ["category.keyword"], size: 100 },
      errors,
      async run({ upstream, input, options }) {
        const body: Record<string, unknown> = {
          query: query(input.filters),
          timeout: `${input.timeoutMs}ms`,
          _source: false,
          track_total_hits: aggregate
            ? false
            : (input as z.output<typeof searchInput>).trackTotalHits,
          size: aggregate ? 0 : (input as z.output<typeof searchInput>).size,
        };
        if (aggregate) {
          const a = input as z.output<typeof aggregationInput>;
          const aggs = Object.fromEntries(
            a.metrics.map((m) => [m.name, { [m.kind]: { field: m.field } }]),
          );
          if (a.bucket) {
            const b = a.bucket;
            body.aggs = {
              buckets: {
                ...(b.kind === "terms"
                  ? { terms: { field: b.field, size: b.size, show_term_doc_count_error: true } }
                  : {
                      date_histogram: {
                        field: b.field,
                        calendar_interval: b.calendarInterval,
                        time_zone: b.timeZone,
                        hard_bounds: { min: b.start, max: b.end },
                      },
                    }),
                aggs,
              },
            };
          } else body.aggs = aggs;
        } else {
          const s = input as z.output<typeof searchInput>;
          if (s.fields.length) body.docvalue_fields = s.fields;
          if (s.sort) body.sort = s.sort.map((v) => ({ [v.field]: v.order }));
          if (s.searchAfter) body.search_after = s.searchAfter;
        }
        const response = await upstream.request({
          method: "POST",
          host: options.clusterOrigin,
          path: `/${encodeURIComponent(options.index)}/_search?allow_partial_search_results=${input.allowPartialResults}`,
          headers: [
            ["accept", "application/json"],
            ["content-type", "application/json"],
          ],
          body: JSON.stringify(body),
        });
        const raw = await readProviderJson(response, product);
        const parsed = searchEnvelope.safeParse(raw);
        if (!parsed.success) throw failure(`${product} returned an unexpected search response`);
        const result = parsed.data;
        if (aggregate && result.aggregations === undefined)
          throw failure(`${product} omitted the requested aggregations`);
        if (
          aggregate &&
          "bucket" in input &&
          input.bucket?.kind === "terms" &&
          !termsAggregations.safeParse(result.aggregations).success
        )
          throw failure(`${product} returned invalid or imprecise terms bucket keys`);
        if (!aggregate) {
          const allowed = new Set((input as z.output<typeof searchInput>).fields);
          for (const item of result.hits.hits) {
            if (!item.fields) continue;
            item.fields = Object.fromEntries(
              Object.entries(item.fields).filter(([k]) => allowed.has(k)),
            );
            if (hasUnsafeInteger(item.fields))
              throw failure(
                `${product} returned an integer field outside exact JSON number precision`,
              );
          }
        }
        const last = result.hits.hits.at(-1);
        return {
          httpStatus: response.status,
          outcome:
            result.timed_out ||
            result._shards.failed > 0 ||
            (product === "OpenSearch" && result._shards.successful < result._shards.total) ||
            result.terminated_early === true
              ? ("partial" as const)
              : ("success" as const),
          result,
          nextSearchAfter:
            !aggregate && "sort" in input && input.sort && last?.sort ? last.sort : null,
        };
      },
    });
  }
  return {
    id: namespace,
    version: "1.0.0",
    apiMajor: API_MAJOR,
    operations: [
      searchOperation(false),
      searchOperation(true),
      defineOperation({
        name: `${namespace}.fields.capabilities`,
        contractMajor: 1,
        description:
          "Read searchable/aggregatable types and per-index conflicts for explicit fields on the bound index or alias.",
        requirements: { authentication: ["static"], connection: true },
        options,
        input: fieldInput,
        output: z.object({
          httpStatus: z.number().int(),
          outcome: z.enum(["success", "partial"]),
          result: fieldCapabilities,
        }),
        example: { fields: ["amount", "category.keyword"] },
        errors,
        async run({ upstream, input, options }) {
          const params = new URLSearchParams({
            fields: input.fields.join(","),
            include_unmapped: String(input.includeUnmapped),
          });
          const response = await upstream.request({
            method: "GET",
            host: options.clusterOrigin,
            path: `/${encodeURIComponent(options.index)}/_field_caps?${params}`,
            headers: [["accept", "application/json"]],
          });
          const raw = await readProviderJson(response, product);
          const parsed = fieldCapabilities.safeParse(raw);
          if (!parsed.success) throw failure(`${product} returned unexpected field capabilities`);
          return {
            httpStatus: response.status,
            outcome:
              (parsed.data._shards?.failed ?? 0) > 0 ||
              (parsed.data.failed_indices ?? 0) > 0 ||
              (parsed.data.failures?.length ?? 0) > 0
                ? ("partial" as const)
                : ("success" as const),
            result: parsed.data,
          };
        },
      }),
    ],
  };
}
