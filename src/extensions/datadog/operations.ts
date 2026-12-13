import { z } from "zod";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

/** Concrete site hosts from Datadog's current endpoint/site documentation. */
export const datadogSites = {
  us1: "https://api.datadoghq.com",
  us3: "https://api.us3.datadoghq.com",
  us5: "https://api.us5.datadoghq.com",
  eu: "https://api.datadoghq.eu",
  ap1: "https://api.ap1.datadoghq.com",
  ap2: "https://api.ap2.datadoghq.com",
  uk1: "https://api.uk1.datadoghq.com",
  "us1-fed": "https://api.ddog-gov.com",
  "us2-fed": "https://api.us2.ddog-gov.com",
} as const;
const options = z.strictObject({
  site: z
    .enum(["us1", "us3", "us5", "eu", "ap1", "ap2", "uk1", "us1-fed", "us2-fed"])
    .default("us1"),
});
const milliseconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const range = { from: milliseconds, to: milliseconds };
const text = z.string().max(16000);
const page = { limit: z.number().int().min(1).max(100).default(25), cursor: z.string().optional() };
const safeMeta = z.object({
  elapsed: z.number().optional(),
  request_id: z.string().optional(),
  status: z.string().optional(),
  page: z.object({ after: z.string().optional() }).optional(),
});
const warning = z.object({ code: z.string().optional(), message: z.string() });
const timeseries = z.object({
  data: z.object({
    type: z.literal("timeseries_response"),
    attributes: z
      .object({
        series: z.array(
          z.object({
            group_tags: z.array(z.string()).optional(),
            query_index: z.number().int().optional(),
            unit: z
              .array(
                z
                  .object({
                    family: z.string().optional(),
                    name: z.string().optional(),
                    plural: z.string().optional(),
                    scale_factor: z.number().optional(),
                    short_name: z.string().optional(),
                  })
                  .nullable(),
              )
              .nullable()
              .optional(),
          }),
        ),
        times: z.array(milliseconds),
        values: z.array(z.array(z.number().nullable())),
      })
      .refine(
        (value) =>
          value.values.length === value.series.length &&
          value.values.every((series) => series.length === value.times.length),
        "Timeseries arrays must align",
      ),
  }),
});
const dashboards = z.object({
  dashboards: z.array(
    z.object({
      id: z.string(),
      title: z.string().optional(),
      layout_type: z.string().optional(),
      created_at: z.string().optional(),
      modified_at: z.string().optional(),
      url: z.string().optional(),
      is_read_only: z.boolean().optional(),
    }),
  ),
});
const monitors = z.object({
  metadata: z
    .object({
      page: z.number().int().optional(),
      page_count: z.number().int().optional(),
      per_page: z.number().int().optional(),
      total_count: z.number().int().optional(),
    })
    .optional(),
  monitors: z.array(
    z.object({
      id: z.number().int(),
      name: z.string().optional(),
      status: z.string().optional(),
      type: z.string().optional(),
      tags: z.array(z.string()).optional(),
      last_triggered_ts: z.number().int().nullable().optional(),
    }),
  ),
});
const logSummary = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.literal("log"),
      attributes: z
        .object({
          timestamp: z.string().optional(),
          host: z.string().optional(),
          service: z.string().optional(),
          status: z.string().optional(),
          tags: z.array(z.string()).optional(),
        })
        .optional(),
    }),
  ),
});
const eventSummary = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.literal("event"),
      attributes: z
        .object({
          timestamp: z.string().optional(),
          host: z.string().optional(),
          service: z.string().optional(),
          status: z.string().optional(),
          tags: z.array(z.string()).optional(),
          attributes: z
            .object({
              title: z.string().optional(),
              service: z.string().optional(),
              hostname: z.string().optional(),
              status: z.string().optional(),
              source_type_name: z.string().optional(),
              monitor_id: z.number().int().nullable().optional(),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
});
const aggregate = z.object({
  data: z.object({
    buckets: z.array(
      z.object({
        by: z.record(z.string(), z.json()).optional(),
        computes: z
          .record(
            z.string(),
            z.union([
              z.string(),
              z.number(),
              z.array(z.object({ time: z.string(), value: z.number() })),
            ]),
          )
          .optional(),
      }),
    ),
  }),
});
type Request = {
  method?: "POST";
  path: string;
  query?: Record<string, unknown> | undefined;
  body?: unknown;
};
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  result: O,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
) {
  const output = z.object({
    outcome: z.enum(["success", "partial", "failed"]),
    httpStatus: z.number().int(),
    result: result.optional(),
    meta: safeMeta.optional(),
    warnings: z.array(warning),
  });
  return defineOperation({
    name: `datadog.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output,
    example,
    errors: [
      "datadog-http-error",
      "datadog-rate-limited",
      "datadog-invalid-response",
      "datadog-response-too-large",
    ],
    async run({ upstream, input, options }) {
      const req = request(input);
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(req.query ?? {}))
        if (value !== undefined) query.set(key, String(value));
      const response = await upstream.request({
        host: `${datadogSites[options.site]}/api`,
        method: req.method ?? "GET",
        path: `${req.path}${query.size ? `?${query}` : ""}`,
        headers: [
          ["accept", "application/json"],
          ...(req.body === undefined
            ? []
            : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      });
      const body = await readProviderJson(response, "Datadog");
      const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const parsed = result.safeParse(body);
      const meta = safeMeta.safeParse(raw.meta);
      const warnings: z.input<typeof warning>[] = [];
      if (raw.meta !== undefined && !meta.success)
        warnings.push({ message: "Datadog response metadata could not be verified" });
      const rawMeta =
        raw.meta && typeof raw.meta === "object" ? (raw.meta as Record<string, unknown>) : {};
      if (rawMeta.warnings !== undefined && !Array.isArray(rawMeta.warnings))
        warnings.push({ message: "Datadog warning metadata could not be verified" });
      if (Array.isArray(rawMeta.warnings))
        for (const entry of rawMeta.warnings) {
          const code =
            entry &&
            typeof entry === "object" &&
            "code" in entry &&
            typeof entry.code === "string" &&
            /^[A-Za-z0-9_.-]{1,128}$/.test(entry.code)
              ? entry.code
              : undefined;
          warnings.push({
            ...(code ? { code } : {}),
            message: "Datadog reported a nonfatal warning; results may be partial",
          });
        }
      if (
        raw.errors !== undefined &&
        raw.errors !== null &&
        raw.errors !== "" &&
        !(Array.isArray(raw.errors) && raw.errors.length === 0)
      )
        warnings.push({ message: "Datadog reported query errors; results may be partial" });
      if (meta.success && meta.data.status && meta.data.status !== "done")
        warnings.push({ message: "Datadog reported incomplete query execution" });
      if (!parsed.success) warnings.push({ message: "Datadog result could not be verified" });
      return {
        outcome: !parsed.success
          ? ("failed" as const)
          : warnings.length
            ? ("partial" as const)
            : ("success" as const),
        httpStatus: response.status,
        ...(parsed.success ? { result: parsed.data as z.input<O> } : {}),
        ...(meta.success ? { meta: meta.data } : {}),
        warnings,
      };
    },
  });
}
const withRange = <T extends z.ZodRawShape>(shape: T) =>
  z
    .strictObject({ ...range, ...shape })
    .refine(
      (value) =>
        (value as { from: number; to: number }).from < (value as { from: number; to: number }).to,
      "from must precede to",
    );
const filter = (from: number, to: number, query: string, indexes?: string[]) => ({
  from: String(from),
  to: String(to),
  query,
  ...(indexes ? { indexes } : {}),
});
const compute = z
  .strictObject({
    aggregation: z.enum([
      "count",
      "cardinality",
      "pc75",
      "pc90",
      "pc95",
      "pc98",
      "pc99",
      "sum",
      "min",
      "max",
      "avg",
      "median",
    ]),
    metric: z.string().optional(),
    type: z.enum(["total", "timeseries"]).default("total"),
    interval: z.string().optional(),
  })
  .refine(
    (value) => value.aggregation === "count" || !!value.metric,
    "This aggregation requires a metric",
  );
const exampleRange = { from: 1760000000000, to: 1760000300000 };
export const datadogProvider: ProviderPackage = {
  id: "datadog",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "metrics.query",
      withRange({
        query: text,
        interval: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      }),
      timeseries,
      ({ from, to, query, interval }) => ({
        method: "POST",
        path: "/v2/query/timeseries",
        body: {
          data: {
            type: "timeseries_request",
            attributes: {
              from,
              to,
              ...(interval === undefined ? {} : { interval }),
              queries: [{ data_source: "metrics", name: "a", query }],
              formulas: [{ formula: "a" }],
            },
          },
        },
      }),
      { ...exampleRange, query: "avg:system.cpu.user{*}" },
      "Query one metric timeseries request using epoch milliseconds. Requires timeseries_query; returns aligned times, series and values without automatic retries.",
    ),
    operation(
      "dashboards.list",
      z.strictObject({
        start: z.number().int().nonnegative().default(0),
        count: z.number().int().min(1).max(100).default(25),
      }),
      dashboards,
      (query) => ({ path: "/v1/dashboard", query }),
      { start: 0, count: 25 },
      "Read one dashboard metadata page; omits widgets, descriptions, authors and full configuration. Requires dashboards_read.",
    ),
    operation(
      "monitors.search",
      z.strictObject({
        query: text.optional(),
        page: z.number().int().nonnegative().default(0),
        per_page: z.number().int().min(1).max(100).default(25),
        sort: z
          .enum(["name,asc", "name,desc", "status,asc", "status,desc", "tags,asc", "tags,desc"])
          .optional(),
      }),
      monitors,
      (query) => ({ path: "/v1/monitor/search", query }),
      { query: "status:alert", page: 0, per_page: 25 },
      "Search one monitor metadata page; excludes monitor queries, messages, options and notifications. Requires monitors_read.",
    ),
    operation(
      "logs.search",
      withRange({
        ...page,
        query: text,
        indexes: z.array(z.string()).min(1).max(20).optional(),
        sort: z.enum(["timestamp", "-timestamp"]).default("-timestamp"),
      }),
      logSummary,
      ({ from, to, query, indexes, cursor, limit, sort }) => ({
        method: "POST",
        path: "/v2/logs/events/search",
        body: {
          filter: filter(from, to, query, indexes),
          sort,
          page: { limit, ...(cursor === undefined ? {} : { cursor }) },
        },
      }),
      { ...exampleRange, query: "service:example", limit: 25 },
      "Search one log page but return only IDs, timestamps, host/service/status/tags. Omits raw log messages and custom attributes. Requires logs_read_data.",
    ),
    operation(
      "logs.aggregate",
      withRange({
        query: text,
        indexes: z.array(z.string()).min(1).max(20).optional(),
        compute: z.array(compute).min(1).max(5),
        group_by: z
          .array(
            z.strictObject({
              facet: z.string().min(1),
              limit: z.number().int().min(1).max(100).default(10),
            }),
          )
          .max(2)
          .optional(),
        cursor: z.string().optional(),
      }),
      aggregate,
      ({ from, to, query, indexes, compute, group_by, cursor }) => ({
        method: "POST",
        path: "/v2/logs/analytics/aggregate",
        body: {
          filter: filter(from, to, query, indexes),
          compute,
          ...(group_by ? { group_by } : {}),
          ...(cursor === undefined ? {} : { page: { cursor } }),
        },
      }),
      {
        ...exampleRange,
        query: "service:example",
        compute: [{ aggregation: "count", type: "total" }],
      },
      "Aggregate selected log data into bounded group buckets or timeseries. Pass returned page.after as cursor explicitly. Requires logs_read_data.",
    ),
    operation(
      "events.search",
      withRange({
        ...page,
        query: text,
        sort: z.enum(["timestamp", "-timestamp"]).default("-timestamp"),
      }),
      eventSummary,
      ({ from, to, query, cursor, limit, sort }) => ({
        path: "/v2/events",
        query: {
          "filter[from]": String(from),
          "filter[to]": String(to),
          "filter[query]": query,
          sort,
          "page[limit]": limit,
          "page[cursor]": cursor,
        },
      }),
      { ...exampleRange, query: "source:example", limit: 25 },
      "Read one event metadata page; excludes raw message/custom attributes and nested monitor configuration. Requires events_read.",
    ),
  ],
};
