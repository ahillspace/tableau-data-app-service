import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "./http-json.ts";
import type { ProviderResponse } from "./provider.ts";
export const metricQueryId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const metricTimestamp = z.number().finite().nonnegative().max(253402300799);
export const metricRange = z
  .strictObject({
    queryId: metricQueryId,
    start: metricTimestamp,
    end: metricTimestamp,
    step: z.number().finite().min(1).max(86400),
  })
  .refine(
    (v) => v.end >= v.start && v.end - v.start <= 7 * 86400,
    "Use an ordered window of at most seven days",
  )
  .refine(
    (v) => Math.floor((v.end - v.start) / v.step) + 1 <= 11000,
    "Use at most 11,000 evaluation points per series",
  );
export const metricInstant = z.strictObject({ queryId: metricQueryId, time: metricTimestamp });
export const metricLabels = z
  .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))
  .max(100)
  .default(["__name__"]);
const value = z.string().regex(/^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|[+-]?Inf)$/);
const sample = z.tuple([metricTimestamp, value]);
const labels = z
  .record(z.string(), z.string().max(4096))
  .refine((v) => Object.keys(v).length <= 100);
export const metricData = z.discriminatedUnion("resultType", [
  z.object({
    resultType: z.literal("vector"),
    result: z.array(z.strictObject({ metric: labels, value: sample })).max(1000),
  }),
  z.object({
    resultType: z.literal("matrix"),
    result: z
      .array(z.strictObject({ metric: labels, values: z.array(sample).max(11000) }))
      .max(1000),
  }),
  z.strictObject({ resultType: z.literal("scalar"), result: sample }),
]);
const envelope = z.object({
  status: z.enum(["success", "error"]),
  data: metricData.optional(),
  errorType: z.string().optional(),
  error: z.string().optional(),
  warnings: z.array(z.string()).max(100).optional(),
  infos: z.array(z.string()).max(100).optional(),
});
export const metricOutput = z.object({
  httpStatus: z.number().int(),
  outcome: z.enum(["success", "partial", "error"]),
  data: metricData.nullable(),
  errorType: z
    .enum([
      "bad_data",
      "cost_limit",
      "timeout",
      "canceled",
      "execution",
      "internal",
      "unavailable",
      "not_found",
      "unknown",
    ])
    .optional(),
  warningCount: z.number().int(),
  infoCount: z.number().int(),
  seriesLimitReached: z.boolean(),
});
export function metricsBase(suffix: string) {
  return z.string().refine((v) => {
    try {
      const u = new URL(v);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        !u.hostname.includes("*") &&
        u.href === v &&
        u.pathname.endsWith(suffix) &&
        /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(u.pathname)
      );
    } catch {
      return false;
    }
  }, `Use an exact HTTPS API base ending in ${suffix}, without credentials or query`);
}
export async function readMetrics(
  response: ProviderResponse,
  provider: string,
  allowedLabels: string[],
  range: boolean,
): Promise<z.output<typeof metricOutput>> {
  const raw = [400, 422, 503].includes(response.status)
    ? await readProviderJsonBody(response, provider)
    : await readProviderJson(response, provider);
  const parsed = envelope.safeParse(raw);
  if (
    !parsed.success ||
    (!parsed.data.data && parsed.data.status === "success") ||
    (response.status >= 400 && parsed.data.status !== "error")
  )
    throw new ServiceError(
      502,
      `${provider.toLowerCase()}-invalid-response`,
      `${provider} returned an unexpected metrics envelope or unsupported histogram/log result`,
      { upstream: "may-have-been-sent" },
    );
  const v = parsed.data;
  const data = v.data ?? null;
  if (data && ((range && data.resultType !== "matrix") || (!range && data.resultType === "matrix")))
    throw new ServiceError(
      502,
      `${provider.toLowerCase()}-result-type`,
      `${provider} result type differs from the requested evaluation`,
      { upstream: "may-have-been-sent" },
    );
  if (data && data.resultType !== "scalar") {
    const total =
      data.resultType === "matrix"
        ? data.result.reduce((n, r) => n + r.values.length, 0)
        : data.result.length;
    if (total > 100000)
      throw new ServiceError(
        502,
        `${provider.toLowerCase()}-sample-limit`,
        `${provider} exceeded the total sample bound`,
        { upstream: "may-have-been-sent" },
      );
    for (const row of data.result)
      row.metric = Object.fromEntries(
        Object.entries(row.metric).filter(([key]) => allowedLabels.includes(key)),
      );
  }
  const errorTypes = [
    "bad_data",
    "cost_limit",
    "timeout",
    "canceled",
    "execution",
    "internal",
    "unavailable",
    "not_found",
  ] as const;
  const errorType = errorTypes.find((t) => t === v.errorType) ?? "unknown";
  return {
    httpStatus: response.status,
    outcome:
      v.status === "error"
        ? data
          ? ("partial" as const)
          : ("error" as const)
        : v.warnings?.length
          ? ("partial" as const)
          : ("success" as const),
    data,
    ...(v.status === "error" ? { errorType } : {}),
    warningCount: v.warnings?.length ?? 0,
    infoCount: v.infos?.length ?? 0,
    seriesLimitReached: !!data && data.resultType !== "scalar" && data.result.length === 1000,
  };
}
