import { z } from "zod";
import { googleOperation, queryString } from "./rest.ts";

const dataHost = "https://analyticsdata.googleapis.com/v1beta";
const adminHost = "https://analyticsadmin.googleapis.com/v1beta";
const propertyId = z.string().regex(/^\d{1,30}$/);
const name = z.string().min(1).max(256);
const date = z.union([z.iso.date(), z.string().regex(/^(?:today|yesterday|[0-9]+daysAgo)$/)]);
const dimensions = z.array(name).max(9).optional(),
  metrics = z.array(name).min(1).max(10);
const filter = z.strictObject({
  fieldName: name,
  matchType: z.enum([
    "EXACT",
    "BEGINS_WITH",
    "ENDS_WITH",
    "CONTAINS",
    "FULL_REGEXP",
    "PARTIAL_REGEXP",
  ]),
  value: z.string().max(4096),
  caseSensitive: z.boolean().default(false),
});
const order = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("metric"), name, desc: z.boolean().default(false) }),
  z.strictObject({ by: z.literal("dimension"), name, desc: z.boolean().default(false) }),
]);
const selection = {
  propertyId,
  dimensions,
  metrics,
  dimensionFilters: z.array(filter).min(1).max(32).optional(),
  orderBy: z.array(order).max(16).optional(),
  limit: z.int().min(1).max(10000).default(100),
  returnPropertyQuota: z.boolean().optional(),
};
const report = z.strictObject({
  ...selection,
  dateRanges: z
    .array(z.strictObject({ startDate: date, endDate: date, name: name.optional() }))
    .min(1)
    .max(4),
  offset: z.int().nonnegative().default(0),
  keepEmptyRows: z.boolean().optional(),
});
const realtime = z.strictObject({
  ...selection,
  minuteRanges: z
    .array(
      z
        .strictObject({
          name: name.optional(),
          startMinutesAgo: z.int().min(0).max(59),
          endMinutesAgo: z.int().min(0).max(59),
        })
        .refine(
          (r) => r.startMinutesAgo >= r.endMinutesAgo,
          "Start must be at least as far back as end",
        ),
    )
    .min(1)
    .max(2)
    .optional(),
});
const cell = z.object({ value: z.string().optional() });
const row = z.object({
  dimensionValues: z.array(cell).optional(),
  metricValues: z.array(cell).optional(),
});
const response = z
  .object({
    metricHeaders: z.array(z.object({ name: z.string(), type: z.string().optional() })),
    dimensionHeaders: z.array(z.object({ name: z.string() })).optional(),
    rows: z.array(row).optional(),
    rowCount: z.int().nonnegative().optional(),
    metadata: z.record(z.string(), z.json()).optional(),
    propertyQuota: z.record(z.string(), z.json()).optional(),
  })
  .catchall(z.json());
function body(input: z.output<typeof report> | z.output<typeof realtime>) {
  const { propertyId: _, dimensions, metrics, dimensionFilters, orderBy, limit, ...rest } = input;
  const filters = dimensionFilters?.map(({ fieldName, ...stringFilter }) => ({
    filter: { fieldName, stringFilter },
  }));
  return {
    ...rest,
    ...("offset" in rest ? { offset: String(rest.offset) } : {}),
    limit: String(limit),
    ...(dimensions ? { dimensions: dimensions.map((name) => ({ name })) } : {}),
    metrics: metrics.map((name) => ({ name })),
    ...(filters
      ? {
          dimensionFilter:
            filters.length === 1 ? filters[0] : { andGroup: { expressions: filters } },
        }
      : {}),
    ...(orderBy
      ? {
          orderBys: orderBy.map((o) =>
            o.by === "metric"
              ? { metric: { metricName: o.name }, desc: o.desc }
              : { dimension: { dimensionName: o.name }, desc: o.desc },
          ),
        }
      : {}),
  };
}
const def = z
  .object({
    apiName: z.string(),
    uiName: z.string().optional(),
    description: z.string().optional(),
  })
  .catchall(z.json());
const sample = { propertyId: "123456789" };
export const analyticsOperations = [
  googleOperation(
    adminHost,
    "analytics.accounts.list",
    "List accessible Analytics accounts and their property summaries.",
    z.strictObject({
      pageSize: z.int().min(1).max(200).default(50),
      pageToken: z.string().min(1).max(8192).optional(),
    }),
    z.object({
      accountSummaries: z
        .array(
          z
            .object({
              account: z.string(),
              displayName: z.string().optional(),
              propertySummaries: z
                .array(
                  z
                    .object({ property: z.string(), displayName: z.string().optional() })
                    .catchall(z.json()),
                )
                .optional(),
            })
            .catchall(z.json()),
        )
        .optional(),
      nextPageToken: z.string().optional(),
    }),
    {},
    (opt) => ({ path: "/accountSummaries" + queryString(opt) }),
  ),
  googleOperation(
    dataHost,
    "analytics.metadata.get",
    "Read available metrics, dimensions and comparisons for one GA4 property.",
    z.strictObject({ propertyId }),
    z
      .object({
        dimensions: z.array(def).optional(),
        metrics: z.array(def).optional(),
        name: z.string(),
      })
      .catchall(z.json()),
    sample,
    ({ propertyId }) => ({ path: `/properties/${propertyId}/metadata` }),
  ),
  googleOperation(
    dataHost,
    "analytics.reports.run",
    "Run a GA4 report with explicit date ranges, metrics, ordering and optional dimension filters.",
    report,
    response,
    {
      ...sample,
      dimensions: ["country"],
      metrics: ["activeUsers"],
      dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
    },
    (input) => ({
      method: "POST",
      path: `/properties/${input.propertyId}:runReport`,
      body: body(input),
    }),
  ),
  googleOperation(
    dataHost,
    "analytics.reports.realtime",
    "Run one real-time report with metrics and optional minute ranges.",
    realtime,
    response,
    { ...sample, dimensions: ["country"], metrics: ["activeUsers"] },
    (input) => ({
      method: "POST",
      path: `/properties/${input.propertyId}:runRealtimeReport`,
      body: body(input),
    }),
  ),
];
