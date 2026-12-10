import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { defineOperation } from "../provider.ts";

export const mulesoftMonitoringHost = "https://anypoint.mulesoft.com/observability/api/v1";
const empty = z.strictObject({});
const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/);
const shape = z.object({
  name: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
});
const descriptor = shape.extend({
  attributes: z.array(shape.extend({ data_type: z.string().optional() })),
  measurements: z.array(shape.extend({ data_type: z.string().optional() })),
});
const offsetRange = z.number().int().min(0).max(1000000);
const input = z
  .strictObject({
    organizationId: segment,
    environmentId: segment,
    metric: z.enum([
      "mulesoft.app.inbound",
      "mulesoft.app.outbound",
      "mulesoft.app.message",
      "mulesoft.api.summary",
      "mulesoft.entity",
    ]),
    measurement: z
      .enum([
        "requests",
        "response_time",
        "response_size",
        "request_size",
        "total_count",
        "error_count",
      ])
      .default("requests"),
    aggregate: z.enum(["sum", "avg", "min", "max", "count"]).default("sum"),
    entityId: segment.optional(),
    groupBy: z.enum(["none", "entity", "status"]).default("none"),
    startTime: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    endTime: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    interval: z.enum(["PT1M", "PT5M", "PT1H", "P1D"]).default("PT5M"),
    limit: z.number().int().min(1).max(2000).default(500),
    offset: offsetRange.default(0),
  })
  .refine(
    (v) =>
      v.startTime < v.endTime &&
      v.endTime - v.startTime <= (v.interval === "PT1M" ? 7 : 30) * 86400000,
    "Use an ordered window within the metric granularity bound",
  )
  .refine(
    (v) =>
      v.metric === "mulesoft.app.message"
        ? ["total_count", "error_count"].includes(v.measurement)
        : v.metric === "mulesoft.api.summary"
          ? ["requests", "response_time", "response_size", "request_size"].includes(v.measurement)
          : ["requests", "response_time"].includes(v.measurement),
    "Measurement is not supported by this metric",
  )
  .refine(
    (v) => v.groupBy !== "status" || v.metric === "mulesoft.api.summary",
    "Status groups require the API summary metric",
  );
const searchWire = z.object({
  data: z.array(
    z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean(), z.null()])),
  ),
  metadata: z
    .object({ pagination: z.object({ next: z.string().nullable().optional() }).optional() })
    .optional(),
});
const invalid = () =>
  new ServiceError(
    502,
    "mulesoft-invalid-response",
    "MuleSoft returned unexpected monitoring data",
    { upstream: "may-have-been-sent" },
  );
function build(value: z.output<typeof input>) {
  const entity =
    value.metric === "mulesoft.api.summary"
      ? "api.instance.id"
      : value.metric === "mulesoft.entity"
        ? "entity.id"
        : "app.id";
  const group =
    value.groupBy === "entity"
      ? entity
      : value.groupBy === "status"
        ? "http.status_code_group"
        : null;
  return `select timestamp, ${value.aggregate}("${value.measurement}") as "value"${group ? `, "${group}"` : ""} from "${value.metric}" where timestamp between ${value.startTime} and ${value.endTime} and "sub_org.id" = '${value.organizationId}' and "env.id" = '${value.environmentId}'${value.entityId ? ` and "${entity}" = '${value.entityId}'` : ""}${group ? ` group by "${group}"` : ""} order by timestamp asc timeseries ${value.interval}`;
}
function continuation(next: string | null | undefined, host = mulesoftMonitoringHost) {
  if (!next) return null;
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw invalid();
  }
  const expected = new URL(`${host}/metrics:search`);
  const raw = url.searchParams.get("offset");
  const offset = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    url.username ||
    url.password ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw invalid();
  return offset;
}
const errors = [
  "mulesoft-http-error",
  "mulesoft-rate-limited",
  "mulesoft-invalid-response",
  "mulesoft-response-too-large",
];
export function mulesoftMetricsOperations(
  baseHost = mulesoftMonitoringHost,
  prefix = "mulesoft.monitoring",
) {
  function discovery<I extends z.ZodType, O extends z.ZodType>(
    name: string,
    input: I,
    result: O,
    path: (value: z.output<I>) => string,
    example: z.JSONType,
    description: string,
  ) {
    return defineOperation({
      name: `${prefix}.${name}`,
      contractMajor: 1,
      description,
      requirements: { apiHosts: [baseHost], connection: true },
      options: empty,
      input,
      output: result,
      example,
      errors,
      async run({ upstream, input }) {
        const response = await upstream.request({
          method: "GET",
          host: baseHost,
          path: path(input),
          headers: [["accept", "application/json"]],
        });
        const body = await readProviderJson(response, "MuleSoft");
        const parsed = result.safeParse(body);
        if (!parsed.success) throw invalid();
        return parsed.data as z.input<O>;
      },
    });
  }
  return [
    discovery(
      "metrics.list",
      empty,
      z.array(shape),
      () => "/metric_types",
      {},
      "List registered Monitoring metric namespaces without querying private metric rows.",
    ),
    discovery(
      "metrics.describe",
      z.strictObject({ metricName: segment }),
      descriptor,
      (value) => `/metric_types/${encodeURIComponent(value.metricName)}:describe`,
      { metricName: "mulesoft.api.summary" },
      "Describe a registered metric namespace before selecting its dimensions and measurements.",
    ),
    defineOperation({
      name: `${prefix}.metrics.query`,
      contractMajor: 1,
      description:
        "Query one bounded AMQL aggregate time-series page with required business-group/environment/time filters, safe identifiers and native scalar rows. No arbitrary query text or client-IP dimensions.",
      requirements: { apiHosts: [baseHost], connection: true },
      options: empty,
      input,
      output: z.object({
        httpStatus: z.number().int(),
        query: z.string(),
        data: searchWire.shape.data,
        nextOffset: z.number().int().nullable(),
        hasMore: z.boolean().nullable(),
        limitReached: z.boolean(),
      }),
      example: {
        organizationId: "business-group-id",
        environmentId: "environment-id",
        metric: "mulesoft.app.inbound",
        startTime: 1767225600000,
        endTime: 1767229200000,
      },
      errors,
      async run({ upstream, input }) {
        const query = build(input);
        const response = await upstream.request({
          method: "POST",
          host: baseHost,
          path: `/metrics:search?${new URLSearchParams({ limit: String(input.limit), offset: String(input.offset) })}`,
          headers: [
            ["accept", "application/json"],
            ["content-type", "application/json"],
          ],
          body: JSON.stringify({ query }),
        });
        const body = await readProviderJson(response, "MuleSoft");
        const parsed = searchWire.safeParse(body);
        if (!parsed.success || parsed.data.data.length > input.limit) throw invalid();
        const next = continuation(parsed.data.metadata?.pagination?.next, baseHost);
        if (next !== null && next <= input.offset) throw invalid();
        const continuationResult = numericContinuation(next, offsetRange);
        return {
          httpStatus: response.status,
          query,
          data: parsed.data.data,
          nextOffset: continuationResult.cursor,
          limitReached: continuationResult.limitReached,
          hasMore: parsed.data.metadata?.pagination ? next !== null : null,
        };
      },
    }),
  ];
}
export const mulesoftMonitoringOperations = mulesoftMetricsOperations();
