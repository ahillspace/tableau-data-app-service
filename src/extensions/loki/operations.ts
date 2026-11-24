import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import {
  metricInstant,
  metricLabels,
  metricOutput,
  metricQueryId,
  metricRange,
  metricsBase,
  readMetrics,
} from "../metrics-reporting.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const expression = z
  .string()
  .min(1)
  .max(4096)
  .regex(
    /^(?:sum|avg|min|max|count|stddev|stdvar|topk|bottomk|count_over_time|rate|bytes_over_time|bytes_rate|avg_over_time|sum_over_time|min_over_time|max_over_time|quantile_over_time|stddev_over_time|stdvar_over_time|absent_over_time)\s*(?:by\s*\([^)]*\)\s*)?\(/,
    "Configure an aggregate metric LogQL expression, not a log selector",
  );
const options = z
  .strictObject({
    apiBase: metricsBase("/loki/api/v1"),
    queries: z
      .array(z.strictObject({ id: metricQueryId, expression }))
      .max(100)
      .default([]),
    allowedLabels: metricLabels,
    tenantId: z
      .string()
      .regex(/^[A-Za-z0-9!_.\-*'()]{1,150}$/)
      .refine((v) => v !== "." && v !== "..", "Use one tenant ID")
      .optional(),
  })
  .refine(
    (v) => new Set(v.queries.map((q) => q.id)).size === v.queries.length,
    "Query IDs must be unique",
  );
function query(range: boolean) {
  return defineOperation({
    name: `loki.metrics.${range ? "range" : "instant"}`,
    contractMajor: 1,
    description:
      "Evaluate one operator-fixed aggregate LogQL report, never raw log streams or administrative APIs.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input: range ? metricRange : metricInstant,
    output: metricOutput,
    example: range
      ? { queryId: "requests", start: 1767225600, end: 1767229200, step: 60 }
      : { queryId: "requests", time: 1767225600 },
    async run({ input, options, upstream }) {
      const q = options.queries.find((q) => q.id === input.queryId);
      if (!q)
        throw new ServiceError(
          400,
          "loki-query-not-allowed",
          "Select an operator-configured aggregate query",
        );
      const v = input as { time?: number; start?: number; end?: number; step?: number };
      const params = new URLSearchParams({
        query: q.expression,
        ...(range
          ? {
              start: new Date(v.start! * 1000).toISOString(),
              end: new Date(v.end! * 1000).toISOString(),
              step: String(v.step),
            }
          : { time: new Date(v.time! * 1000).toISOString() }),
      });
      const response = await upstream.request({
        host: options.apiBase,
        path: `/${range ? "query_range" : "query"}?${params}`,
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ...(options.tenantId ? [["X-Scope-OrgID", options.tenantId] as [string, string]] : []),
        ],
      });
      return readMetrics(response, "Loki", options.allowedLabels, range);
    },
  });
}
export const lokiProvider: ProviderPackage = {
  id: "loki",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [query(false), query(true)],
};
