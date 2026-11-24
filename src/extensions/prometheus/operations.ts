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

const options = z
  .strictObject({
    apiBase: metricsBase("/api/v1"),
    queries: z
      .array(z.strictObject({ id: metricQueryId, expression: z.string().min(1).max(4096) }))
      .max(100)
      .default([]),
    allowedLabels: metricLabels,
  })
  .refine(
    (v) => new Set(v.queries.map((q) => q.id)).size === v.queries.length,
    "Query IDs must be unique",
  );
function query(range: boolean) {
  return defineOperation({
    name: `prometheus.query.${range ? "range" : "instant"}`,
    contractMajor: 1,
    description:
      "Evaluate one operator-fixed PromQL report at a bounded instant or range; no query interpolation or administrative API.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input: range ? metricRange : metricInstant,
    output: metricOutput,
    example: range
      ? { queryId: "availability", start: 1767225600, end: 1767229200, step: 60 }
      : { queryId: "availability", time: 1767225600 },
    async run({ input, options, upstream }) {
      const q = options.queries.find((q) => q.id === input.queryId);
      if (!q)
        throw new ServiceError(
          400,
          "prometheus-query-not-allowed",
          "Select an operator-configured reporting query",
        );
      const v = input as { time?: number; start?: number; end?: number; step?: number };
      const body = new URLSearchParams({
        query: q.expression,
        timeout: "10s",
        limit: "1000",
        ...(range
          ? { start: String(v.start), end: String(v.end), step: String(v.step) }
          : { time: String(v.time) }),
      }).toString();
      const response = await upstream.request({
        host: options.apiBase,
        path: range ? "/query_range" : "/query",
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/x-www-form-urlencoded"],
        ],
        body,
      });
      return readMetrics(response, "Prometheus", options.allowedLabels, range);
    },
  });
}
export const prometheusProvider: ProviderPackage = {
  id: "prometheus",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [query(false), query(true)],
};
