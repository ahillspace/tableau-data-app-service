import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const project = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  metricType = z.string().regex(/^[a-z][a-z0-9.-]*\/[A-Za-z0-9_./-]{1,255}$/),
  label = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/);
const options = z.strictObject({
  projectId: project,
  metricType,
  resourceType: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,99}$/)
    .optional(),
  alignmentPeriodSeconds: z.number().int().min(60).max(86400).default(300),
  aligner: z
    .enum([
      "ALIGN_MEAN",
      "ALIGN_SUM",
      "ALIGN_MAX",
      "ALIGN_MIN",
      "ALIGN_RATE",
      "ALIGN_DELTA",
      "ALIGN_COUNT",
      "ALIGN_FRACTION_TRUE",
      "ALIGN_PERCENTILE_95",
    ])
    .default("ALIGN_MEAN"),
  reducer: z
    .enum(["REDUCE_NONE", "REDUCE_MEAN", "REDUCE_SUM", "REDUCE_MAX", "REDUCE_MIN", "REDUCE_COUNT"])
    .default("REDUCE_NONE"),
  groupByFields: z
    .array(
      z.string().regex(/^(?:resource\.type|(?:resource|metric)\.labels\.[A-Za-z_][A-Za-z0-9_]*)$/),
    )
    .max(10)
    .default([]),
  metricLabels: z.array(label).max(20).default([]),
  resourceLabels: z.array(label).max(20).default(["project_id", "zone"]),
});
function validInteger(value: string, nonnegative = false) {
  return (
    /^-?\d{1,40}$/.test(value) &&
    BigInt(value) >= (nonnegative ? 0n : -(1n << 63n)) &&
    BigInt(value) < 1n << 63n
  );
}
const cursor = z.string().min(1).max(8192),
  integer = z
    .string()
    .regex(/^-?\d{1,40}$/)
    .refine((v) => validInteger(v)),
  numeric = z.number().finite();
const distribution = z.object({
  count: integer.refine((v) => validInteger(v, true)),
  mean: numeric.optional(),
  sumOfSquaredDeviation: numeric.optional(),
  range: z.object({ min: numeric, max: numeric }).optional(),
  bucketOptions: z
    .object({
      linearBuckets: z
        .object({ numFiniteBuckets: z.number().int(), width: numeric, offset: numeric })
        .optional(),
      exponentialBuckets: z
        .object({ numFiniteBuckets: z.number().int(), growthFactor: numeric, scale: numeric })
        .optional(),
      explicitBuckets: z.object({ bounds: z.array(numeric).max(200) }).optional(),
    })
    .optional(),
  bucketCounts: z
    .array(integer.refine((v) => validInteger(v, true)))
    .max(202)
    .optional(),
});
const value = z.union([
  z.strictObject({ boolValue: z.boolean() }),
  z.strictObject({ int64Value: integer }),
  z.strictObject({ doubleValue: numeric }),
  z.strictObject({ stringValue: z.string().max(4096) }),
  z.strictObject({ distributionValue: distribution }),
]);
const descriptor = z.object({
  name: z.string(),
  type: z.string(),
  displayName: z.string().optional(),
  metricKind: z.string(),
  valueType: z.string(),
  unit: z.string().optional(),
  labels: z
    .array(z.object({ key: z.string(), valueType: z.string().optional() }))
    .max(100)
    .optional(),
  metadata: z
    .object({ samplePeriod: z.string().optional(), ingestDelay: z.string().optional() })
    .optional(),
});
const series = z.object({
  metric: z.object({ type: z.string(), labels: z.record(z.string(), z.string()).optional() }),
  resource: z.object({ type: z.string(), labels: z.record(z.string(), z.string()).optional() }),
  metricKind: z.enum(["GAUGE", "DELTA", "CUMULATIVE"]),
  valueType: z.enum(["BOOL", "INT64", "DOUBLE", "STRING", "DISTRIBUTION"]),
  unit: z.string().optional(),
  points: z
    .array(
      z.object({
        interval: z.object({
          startTime: z.iso.datetime({ offset: true }).optional(),
          endTime: z.iso.datetime({ offset: true }),
        }),
        value,
      }),
    )
    .max(500),
});
function operation(timeseries: boolean) {
  const input = timeseries
    ? z
        .strictObject({
          startTime: z.iso.datetime({ offset: true }),
          endTime: z.iso.datetime({ offset: true }),
          pageSize: z.number().int().min(1).max(500).default(100),
          pageToken: cursor.optional(),
        })
        .refine(
          (v) =>
            Date.parse(v.startTime) < Date.parse(v.endTime) &&
            Date.parse(v.endTime) - Date.parse(v.startTime) <= 86400000,
          "Use an increasing interval of at most 24 hours",
        )
    : z.strictObject({
        pageSize: z.number().int().min(1).max(100).default(25),
        pageToken: cursor.optional(),
      });
  const result = timeseries
    ? z.object({
        timeSeries: z.array(series).max(500).optional(),
        nextPageToken: cursor.optional(),
        unit: z.string().optional(),
        executionErrors: z.array(z.unknown()).max(100).optional(),
      })
    : z.object({
        metricDescriptors: z.array(descriptor).max(100).optional(),
        nextPageToken: cursor.optional(),
      });
  return defineOperation({
    name: `google-cloud-monitoring.${timeseries ? "time-series.list" : "metric-descriptors.list"}`,
    contractMajor: 1,
    description:
      "Read a fixed Cloud project/metric descriptor or bounded aligned time-series page with native value kinds, projected labels and explicit partial failures.",
    requirements: {
      apiHosts: ["https://monitoring.googleapis.com/v3/projects"],
      authentication: ["jwt_bearer", "authorization_code"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      outcome: z.enum(["success", "partial"]),
      result,
      executionErrorCount: z.number().int(),
    }),
    example: timeseries
      ? { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-02T00:00:00Z" }
      : {},
    async run({ input, options, upstream }) {
      const v = input as {
        startTime?: string;
        endTime?: string;
        pageSize: number;
        pageToken?: string;
      };
      const q = new URLSearchParams({
        filter: `metric.type = "${options.metricType}"${timeseries ? ` AND project = "${options.projectId}"${options.resourceType ? ` AND resource.type = "${options.resourceType}"` : ""}` : ""}`,
        pageSize: String(v.pageSize),
      });
      if (v.pageToken) q.set("pageToken", v.pageToken);
      if (timeseries) {
        q.set("view", "FULL");
        q.set("interval.startTime", v.startTime!);
        q.set("interval.endTime", v.endTime!);
        q.set("aggregation.alignmentPeriod", `${options.alignmentPeriodSeconds}s`);
        q.set("aggregation.perSeriesAligner", options.aligner);
        q.set("aggregation.crossSeriesReducer", options.reducer);
        for (const field of options.groupByFields) q.append("aggregation.groupByFields", field);
      }
      const response = await upstream.request({
        host: "https://monitoring.googleapis.com/v3/projects",
        path: `/${options.projectId}/${timeseries ? "timeSeries" : "metricDescriptors"}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = result.safeParse(await readProviderJson(response, "GoogleCloudMonitoring"));
      if (!parsed.success)
        throw new ServiceError(
          502,
          "google-cloud-monitoring-invalid-response",
          "Google returned unexpected bounded metric data",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data as {
        timeSeries?: z.output<typeof series>[];
        metricDescriptors?: z.output<typeof descriptor>[];
        nextPageToken?: string;
        executionErrors?: unknown[];
      };
      if (r.nextPageToken && r.nextPageToken === v.pageToken)
        throw new ServiceError(
          502,
          "google-cloud-monitoring-nonadvancing-page",
          "Google repeated the metric page token",
          { upstream: "may-have-been-sent" },
        );
      if (timeseries) {
        if ((r.timeSeries ?? []).reduce((sum, s) => sum + s.points.length, 0) > v.pageSize)
          throw new ServiceError(
            502,
            "google-cloud-monitoring-point-bound",
            "Google exceeded the FULL page point bound",
            { upstream: "may-have-been-sent" },
          );
        for (const s of r.timeSeries ?? []) {
          if (
            s.metric.type !== options.metricType ||
            (options.resourceType && s.resource.type !== options.resourceType) ||
            (s.resource.labels?.project_id && s.resource.labels.project_id !== options.projectId)
          )
            throw new ServiceError(
              502,
              "google-cloud-monitoring-binding-mismatch",
              "Google returned another project/metric/resource",
              { upstream: "may-have-been-sent" },
            );
          const key = {
            BOOL: "boolValue",
            INT64: "int64Value",
            DOUBLE: "doubleValue",
            STRING: "stringValue",
            DISTRIBUTION: "distributionValue",
          }[s.valueType];
          if (s.points.some((p) => !(key in p.value)))
            throw new ServiceError(
              502,
              "google-cloud-monitoring-value-mismatch",
              "Google returned a value inconsistent with the native value type",
              { upstream: "may-have-been-sent" },
            );
          s.metric.labels = Object.fromEntries(
            Object.entries(s.metric.labels ?? {}).filter(([k]) => options.metricLabels.includes(k)),
          );
          s.resource.labels = Object.fromEntries(
            Object.entries(s.resource.labels ?? {}).filter(([k]) =>
              options.resourceLabels.includes(k),
            ),
          );
        }
      } else if (
        (r.metricDescriptors?.length ?? 0) > v.pageSize ||
        r.metricDescriptors?.some(
          (d) =>
            d.type !== options.metricType ||
            !d.name.startsWith(`projects/${options.projectId}/metricDescriptors/`),
        )
      )
        throw new ServiceError(
          502,
          "google-cloud-monitoring-binding-mismatch",
          "Google returned another descriptor or exceeded the page bound",
          { upstream: "may-have-been-sent" },
        );
      const count = r.executionErrors?.length ?? 0;
      delete r.executionErrors;
      return {
        httpStatus: response.status,
        outcome: count ? ("partial" as const) : ("success" as const),
        result: parsed.data,
        executionErrorCount: count,
      };
    },
  });
}
export const googleCloudMonitoringProvider: ProviderPackage = {
  id: "google-cloud-monitoring",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
