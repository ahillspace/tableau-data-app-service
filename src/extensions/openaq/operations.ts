import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const host = "https://api.openaq.org/v3";
const options = z.strictObject({
  locationId: z.int().positive(),
  sensorIds: z
    .array(z.int().positive())
    .min(1)
    .max(50)
    .refine((a) => new Set(a).size === a.length),
});
const dt = z.object({
  utc: z.iso.datetime({ offset: true }),
  local: z.iso.datetime({ offset: true }),
});
const parameter = z.object({
  id: z.int(),
  name: z.string(),
  units: z.string(),
  displayName: z.string().nullable().optional(),
});
const sensor = z.object({
  id: z.int(),
  name: z.string(),
  parameter,
  datetimeFirst: dt.nullable().optional(),
  datetimeLast: dt.nullable().optional(),
});
const entity = z.object({ id: z.int(), name: z.string() });
const location = z.object({
  id: z.int(),
  name: z.string().nullable().optional(),
  locality: z.string().nullable().optional(),
  timezone: z.string(),
  country: z.object({ id: z.int().nullable().optional(), code: z.string(), name: z.string() }),
  owner: entity,
  provider: entity,
  isMobile: z.boolean(),
  isMonitor: z.boolean(),
  sensors: z.array(z.object({ id: z.int(), name: z.string(), parameter })).max(1000),
  datetimeFirst: dt.nullable().optional(),
  datetimeLast: dt.nullable().optional(),
  licenses: z
    .array(
      z.object({
        id: z.int(),
        name: z.string(),
        attribution: z.object({
          name: z.string().nullable().optional(),
          url: z.string().nullable().optional(),
        }),
      }),
    )
    .nullable()
    .optional(),
});
const meta = z.object({
  page: z.int().positive(),
  limit: z.int().positive(),
  found: z.union([z.int().nonnegative(), z.string(), z.null()]).optional(),
});
const period = z.object({
  label: z.string(),
  interval: z.string(),
  datetimeFrom: dt.nullable().optional(),
  datetimeTo: dt.nullable().optional(),
});
const coverage = z.object({
  expectedCount: z.int(),
  expectedInterval: z.string(),
  observedCount: z.int(),
  observedInterval: z.string(),
  percentComplete: z.number(),
  percentCoverage: z.number(),
  datetimeFrom: dt.nullable().optional(),
  datetimeTo: dt.nullable().optional(),
});
const measurement = z.object({
  value: z.number().nullable().optional(),
  flagInfo: z.object({ hasFlags: z.boolean() }),
  parameter,
  period: period.nullable().optional(),
  coverage: coverage.nullable().optional(),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["header"] as const,
  apiHosts: [host],
  connection: true,
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "OpenAQ returned a mismatched location, sensor, parameter or result page",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function sensors(c: ProviderContext, o: z.output<typeof options>) {
  const p = parse(
    z.object({ results: z.array(sensor).max(1000) }),
    await readProviderJson(
      await c.upstream.request({
        host,
        path: `/locations/${o.locationId}/sensors`,
        method: "GET",
        headers: [["accept", "application/json"]],
      }),
    ),
  );
  if (new Set(p.results.map((s) => s.id)).size !== p.results.length) invalid();
  return p.results;
}
export const openaqProvider: ProviderPackage = {
  id: "openaq",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "openaq.location.get",
      contractMajor: 1,
      description:
        "Fixed location sensor/parameter identity, data dates and source/attribution metadata; no coordinate exposure.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({ location }),
      example: {},
      errors,
      async run(c) {
        const p = parse(
          z.object({ results: z.array(location).length(1) }),
          await readProviderJson(
            await c.upstream.request({
              host,
              path: `/locations/${c.options.locationId}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (p.results[0]!.id !== c.options.locationId) invalid();
        return { location: p.results[0]! };
      },
    }),
    defineOperation({
      name: "openaq.sensors.list",
      contractMajor: 1,
      description:
        "Sensor/parameter metadata from one fixed location, projected to configured sensor IDs with explicit missing IDs.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        locationId: z.int(),
        sensors: z.array(sensor).max(50),
        missingSensorIds: z.array(z.int()),
      }),
      example: {},
      errors,
      async run(c) {
        const rows = await sensors(c, c.options);
        return {
          locationId: c.options.locationId,
          sensors: rows.filter((s) => c.options.sensorIds.includes(s.id)),
          missingSensorIds: c.options.sensorIds.filter((id) => !rows.some((s) => s.id === id)),
        };
      },
    }),
    defineOperation({
      name: "openaq.measurements.query",
      contractMajor: 1,
      description:
        "Preflight configured sensor membership/units then one raw measurement page in an explicit <=31-day interval; flags/coverage/periods retained.",
      requirements,
      options,
      input: z
        .strictObject({
          sensorId: z.int().positive(),
          datetimeFrom: z.iso.datetime({ offset: true }),
          datetimeTo: z.iso.datetime({ offset: true }),
          page: z.int().min(1).max(1000).default(1),
          limit: z.int().min(1).max(1000).default(100),
        })
        .refine(
          (i) =>
            Date.parse(i.datetimeTo) >= Date.parse(i.datetimeFrom) &&
            Date.parse(i.datetimeTo) - Date.parse(i.datetimeFrom) <= 31 * 86400000,
        ),
      output: z.object({
        locationId: z.int(),
        sensorId: z.int(),
        parameter,
        results: z.array(measurement).max(1000),
        meta,
        nextPage: z.int().nullable(),
        hasMorePossible: z.boolean(),
        paginationCertainty: z.enum(["reported-total", "page-size"]),
        pageLimitReached: z.boolean(),
        queriedAt: z.iso.datetime(),
        lastObservationUtc: z.string().nullable(),
      }),
      example: {
        sensorId: 3917,
        datetimeFrom: "2025-01-01T00:00:00Z",
        datetimeTo: "2025-01-02T00:00:00Z",
        page: 1,
        limit: 100,
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        if (!o.sensorIds.includes(i.sensorId))
          throw new ServiceError(
            400,
            "invalid-input",
            "Sensor is outside the fixed configured selection",
            { upstream: "not-sent" },
          );
        const s = (await sensors(c, o)).find((s) => s.id === i.sensorId);
        if (!s) invalid();
        const q = new URLSearchParams({
          datetime_from: i.datetimeFrom,
          datetime_to: i.datetimeTo,
          page: String(i.page),
          limit: String(i.limit),
        });
        const p = parse(
          z.object({ meta, results: z.array(measurement).max(i.limit) }),
          await readProviderJson(
            await c.upstream.request({
              host,
              path: `/sensors/${i.sensorId}/measurements?${q}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (
          p.meta.page !== i.page ||
          p.meta.limit !== i.limit ||
          p.results.some(
            (r) => r.parameter.id !== s.parameter.id || r.parameter.units !== s.parameter.units,
          )
        )
          invalid();
        const reported = typeof p.meta.found === "number";
        const more = reported
          ? i.page * i.limit < (p.meta.found as number)
          : p.results.length === i.limit;
        const dates = p.results
          .flatMap((r) => (r.period?.datetimeTo ? [r.period.datetimeTo.utc] : []))
          .sort((a, b) => Date.parse(b) - Date.parse(a));
        return {
          locationId: o.locationId,
          sensorId: i.sensorId,
          parameter: s.parameter,
          results: p.results,
          meta: p.meta,
          nextPage: more && i.page < 1000 ? i.page + 1 : null,
          hasMorePossible: more,
          paginationCertainty: reported ? ("reported-total" as const) : ("page-size" as const),
          pageLimitReached: more && i.page === 1000,
          queriedAt: new Date().toISOString(),
          lastObservationUtc: dates[0] ?? null,
        };
      },
    }),
  ],
};
