import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://playdeveloperreporting.googleapis.com/v1beta1";
const packageName = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/);
const options = z.strictObject({ packageName });
const civil = z.object({
  year: z.int().min(1).max(9999),
  month: z.int().min(1).max(12),
  day: z.int().min(1).max(31),
  hours: z.int().min(0).max(23).optional(),
  minutes: z.int().min(0).max(59).optional(),
  seconds: z.int().min(0).max(59).optional(),
  nanos: z.int().min(0).max(999999999).optional(),
  timeZone: z.object({ id: z.string(), version: z.string().optional() }).optional(),
  utcOffset: z.string().optional(),
});
const decimal = z.object({
  value: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/),
});
const metric = z.object({
  metric: z.string(),
  decimalValue: decimal,
  decimalValueConfidenceInterval: z.object({ lowerBound: decimal, upperBound: decimal }).optional(),
});
const row = z.object({
  aggregationPeriod: z.literal("DAILY"),
  startTime: civil,
  dimensions: z.array(z.never()).max(0).optional(),
  metrics: z.array(metric).max(3),
});
const cursor = z.strictObject({
  token: z.string().min(1).max(8192),
  packageName,
  metricSet: z.enum(["crashRateMetricSet", "anrRateMetricSet"]),
  fromDate: z.iso.date(),
  toDate: z.iso.date(),
});
const query = z
  .strictObject({ fromDate: z.iso.date(), toDate: z.iso.date(), cursor: cursor.optional() })
  .refine(
    (v) => v.fromDate < v.toDate && Date.parse(v.toDate) - Date.parse(v.fromDate) <= 90 * 86400000,
    "Use an ordered end-exclusive interval of at most 90 days",
  );
function invalid() {
  return new ServiceError(
    502,
    "playreporting-invalid-response",
    "Google Play returned invalid or out-of-bound aggregate metrics",
    { upstream: "may-have-been-sent" },
  );
}
function date(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return { year, month, day, timeZone: { id: "America/Los_Angeles" } };
}
function civilDate(v: z.output<typeof civil>) {
  return `${String(v.year).padStart(4, "0")}-${String(v.month).padStart(2, "0")}-${String(v.day).padStart(2, "0")}`;
}
const common = {
  contractMajor: 1,
  requirements: {
    authentication: ["jwt_bearer", "authorization_code"],
    credentialPlacements: ["bearer"],
    connection: true,
  },
  options,
  requiredApiHosts: () => [host],
  errors: [
    "playreporting-http-error",
    "playreporting-rate-limited",
    "playreporting-invalid-response",
    "playreporting-response-too-large",
    "playreporting-invalid-cursor",
  ],
} as const;
const freshness = z.object({
  name: z.string(),
  freshnessInfo: z
    .object({
      freshnesses: z
        .array(
          z.object({
            aggregationPeriod: z.enum([
              "DAILY",
              "HOURLY",
              "FULL_RANGE",
              "AGGREGATION_PERIOD_UNSPECIFIED",
            ]),
            latestEndTime: civil,
          }),
        )
        .max(10),
    })
    .optional(),
});
function operations(kind: "crash" | "anr") {
  const metricSet: "crashRateMetricSet" | "anrRateMetricSet" =
      kind === "crash" ? "crashRateMetricSet" : "anrRateMetricSet",
    metrics =
      kind === "crash"
        ? ["crashRate", "userPerceivedCrashRate", "distinctUsers"]
        : ["anrRate", "userPerceivedAnrRate", "distinctUsers"];
  return [
    defineOperation({
      ...common,
      name: `google-play-reporting.${kind}.get`,
      description:
        "Read fixed app aggregate metric-set freshness metadata; no individual crash reports",
      input: z.strictObject({}),
      example: {},
      output: freshness,
      async run(c) {
        const name = `apps/${c.options.packageName}/${metricSet}`;
        const parsed = freshness.safeParse(
          await readProviderJson(
            await c.upstream.request({
              host,
              path: `/${name}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
            "PlayReporting",
          ),
        );
        if (!parsed.success || parsed.data.name !== name) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      ...common,
      name: `google-play-reporting.${kind}.query-daily`,
      description:
        "Read bounded daily aggregate rates and rounded user denominator for one fixed app; no dimensions, filters or individual reports",
      input: query,
      example: { fromDate: "2026-01-01", toDate: "2026-02-01" },
      output: z.object({
        rows: z.array(row).max(100),
        next: cursor.nullable(),
        timezone: z.literal("America/Los_Angeles"),
        endExclusive: z.literal(true),
      }),
      async run(c) {
        const token = c.input.cursor;
        if (
          token &&
          (token.packageName !== c.options.packageName ||
            token.metricSet !== metricSet ||
            token.fromDate !== c.input.fromDate ||
            token.toDate !== c.input.toDate)
        )
          throw new ServiceError(
            400,
            "playreporting-invalid-cursor",
            "Use the continuation with the original app, metric and dates",
          );
        const body = {
          timelineSpec: {
            aggregationPeriod: "DAILY",
            startTime: date(c.input.fromDate),
            endTime: date(c.input.toDate),
          },
          metrics,
          dimensions: [],
          userCohort: "OS_PUBLIC",
          pageSize: 100,
          ...(token ? { pageToken: token.token } : {}),
        };
        const parsed = z
          .object({
            rows: z.array(row).max(100).default([]),
            nextPageToken: z.string().max(8192).optional(),
          })
          .safeParse(
            await readProviderJson(
              await c.upstream.request({
                host,
                path: `/apps/${c.options.packageName}/${metricSet}:query`,
                method: "POST",
                headers: [
                  ["accept", "application/json"],
                  ["content-type", "application/json"],
                ],
                body: JSON.stringify(body),
              }),
              "PlayReporting",
            ),
          );
        if (!parsed.success) throw invalid();
        for (const r of parsed.data.rows) {
          const day = civilDate(r.startTime);
          if (
            !z.iso.date().safeParse(day).success ||
            day < c.input.fromDate ||
            day >= c.input.toDate ||
            r.startTime.hours ||
            r.startTime.minutes ||
            r.startTime.seconds ||
            r.startTime.nanos ||
            (r.startTime.timeZone && r.startTime.timeZone.id !== "America/Los_Angeles") ||
            r.metrics.some((m) => !metrics.includes(m.metric)) ||
            new Set(r.metrics.map((m) => m.metric)).size !== r.metrics.length
          )
            throw invalid();
        }
        const next = parsed.data.nextPageToken;
        if (next && next === token?.token) throw invalid();
        return {
          rows: parsed.data.rows,
          next: next
            ? {
                token: next,
                packageName: c.options.packageName,
                metricSet,
                fromDate: c.input.fromDate,
                toDate: c.input.toDate,
              }
            : null,
          timezone: "America/Los_Angeles" as const,
          endExclusive: true as const,
        };
      },
    }),
  ];
}
export const googlePlayReportingProvider: ProviderPackage = {
  id: "google-play-reporting",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [...operations("crash"), ...operations("anr")],
};
