import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  feedBase: z.url({ abort: true }).refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !v.endsWith("/") &&
      /^\/(?:[A-Za-z0-9_.~-]+\/?)*$/.test(u.pathname)
    );
  }),
  version: z.enum(["2.3", "3.0"]),
  stationIds: z
    .array(z.string().min(1).max(255))
    .max(1000)
    .default([])
    .refine((a) => new Set(a).size === a.length),
  maxAgeSeconds: z.int().min(1).max(86400).default(300),
});
const paging = z.strictObject({
  offset: z.int().min(0).max(100000).default(0),
  limit: z.int().min(1).max(1000).default(100),
});
const id = z.string().min(1).max(255),
  count = z.int().nonnegative();
const date = z.iso.datetime({ offset: true });
const names = z.array(z.object({ text: z.string(), language: z.string().nullable() }));
const infoBase = z.object({
  station_id: id,
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  capacity: count.optional(),
});
const info23 = infoBase.extend({ name: z.string() });
const info30 = infoBase.extend({
  name: z.array(z.object({ text: z.string(), language: z.string() })).min(1),
});
const statusBase = z.object({
  station_id: id,
  num_docks_available: count.optional(),
  num_docks_disabled: count.optional(),
  vehicle_types_available: z.array(z.object({ vehicle_type_id: id, count })).optional(),
});
const flag23 = z.union([z.literal(0), z.literal(1)]);
const status23 = statusBase.extend({
  num_bikes_available: count,
  num_bikes_disabled: count.optional(),
  is_installed: flag23,
  is_renting: flag23,
  is_returning: flag23,
  last_reported: z.int().nonnegative(),
});
const status30 = statusBase.extend({
  num_vehicles_available: count,
  num_vehicles_disabled: count.optional(),
  is_installed: z.boolean(),
  is_renting: z.boolean(),
  is_returning: z.boolean(),
  last_reported: date,
});
const envelope = z.object({
  version: z.enum(["2.3", "3.0"]),
  last_updated: z.union([z.int().nonnegative(), date]),
  ttl: count,
  data: z.object({ stations: z.array(z.unknown()).max(100000) }),
});
const freshness = {
  version: z.enum(["2.3", "3.0"]),
  lastUpdated: z.union([z.number(), z.string()]),
  lastUpdatedUtc: date,
  ttlSeconds: count,
  fetchedAt: date,
  ageSeconds: z.number(),
  stale: z.boolean(),
  refreshDue: z.boolean(),
  futureTimestamp: z.boolean(),
  missingStationIds: z.array(id),
  totalSelected: count,
  nextOffset: z.int().nullable(),
};
const requirements = { authentication: ["none"] as const, connection: false };
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "GBFS returned a mismatched version or invalid station feed",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
function time(v: number | string) {
  const ms = typeof v === "number" ? v * 1000 : Date.parse(v);
  if (!Number.isFinite(ms) || ms > 8640000000000000) invalid();
  return { ms, utc: new Date(ms).toISOString() };
}
function page<T extends { stationId: string }>(
  rows: T[],
  p: z.output<typeof paging>,
  o: z.output<typeof options>,
  e: z.output<typeof envelope>,
) {
  if (
    e.version !== o.version ||
    (o.version === "2.3" ? typeof e.last_updated !== "number" : typeof e.last_updated !== "string")
  )
    invalid();
  if (new Set(rows.map((r) => r.stationId)).size !== rows.length) invalid();
  const selected = o.stationIds.length
    ? rows.filter((r) => o.stationIds.includes(r.stationId))
    : rows;
  const observed = time(e.last_updated),
    now = Date.now(),
    age = Math.max(0, (now - observed.ms) / 1000);
  return {
    version: e.version,
    lastUpdated: e.last_updated,
    lastUpdatedUtc: observed.utc,
    ttlSeconds: e.ttl,
    fetchedAt: new Date(now).toISOString(),
    ageSeconds: age,
    stale: age > o.maxAgeSeconds,
    refreshDue: e.ttl === 0 || age >= e.ttl,
    futureTimestamp: observed.ms > now + 60000,
    missingStationIds: o.stationIds.filter((id) => !rows.some((row) => row.stationId === id)),
    totalSelected: selected.length,
    nextOffset: p.offset + p.limit < selected.length ? p.offset + p.limit : null,
    stations: selected.slice(p.offset, p.offset + p.limit),
  };
}
export const gbfsProvider: ProviderPackage = {
  id: "gbfs",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "gbfs.stations.information",
      contractMajor: 1,
      description:
        "One fixed station_information.json; separate GBFS2.3/3.0 schemas normalize station names and preserve publisher freshness.",
      requirements,
      options,
      input: paging,
      output: z.object({
        ...freshness,
        stations: z
          .array(
            z.object({
              stationId: id,
              names,
              latitude: z.number(),
              longitude: z.number(),
              capacity: count.optional(),
            }),
          )
          .max(1000),
      }),
      example: { offset: 0, limit: 25 },
      errors,
      async run(c) {
        const e = parse(
          envelope,
          await readProviderJson(
            await c.upstream.request({
              host: c.options.feedBase,
              path: "/station_information.json",
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        const rows =
          e.version === "2.3"
            ? parse(z.array(info23), e.data.stations).map((s) => ({
                stationId: s.station_id,
                names: [{ text: s.name, language: null as string | null }],
                latitude: s.lat,
                longitude: s.lon,
                ...(s.capacity !== undefined ? { capacity: s.capacity } : {}),
              }))
            : parse(z.array(info30), e.data.stations).map((s) => ({
                stationId: s.station_id,
                names: s.name,
                latitude: s.lat,
                longitude: s.lon,
                ...(s.capacity !== undefined ? { capacity: s.capacity } : {}),
              }));
        return page(rows, c.input, c.options, e);
      },
    }),
    defineOperation({
      name: "gbfs.stations.status",
      contractMajor: 1,
      description:
        "Station-level availability only, with version-correct counts/flags/timestamps and explicit stale-station signals; no live vehicle locations.",
      requirements,
      options,
      input: paging,
      output: z.object({
        ...freshness,
        stations: z
          .array(
            z.object({
              stationId: id,
              numVehiclesAvailable: count,
              numVehiclesDisabled: count.optional(),
              numDocksAvailable: count.optional(),
              numDocksDisabled: count.optional(),
              isInstalled: z.boolean(),
              isRenting: z.boolean(),
              isReturning: z.boolean(),
              lastReportedUtc: date,
              stationAgeSeconds: z.number(),
              stationStale: z.boolean(),
              stationFutureTimestamp: z.boolean(),
              vehicleTypesAvailable: z.array(z.object({ vehicle_type_id: id, count })).optional(),
            }),
          )
          .max(1000),
      }),
      example: { offset: 0, limit: 25 },
      errors,
      async run(c) {
        const e = parse(
          envelope,
          await readProviderJson(
            await c.upstream.request({
              host: c.options.feedBase,
              path: "/station_status.json",
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        const source =
          e.version === "2.3"
            ? parse(z.array(status23), e.data.stations).map((s) => ({
                ...s,
                available: s.num_bikes_available,
                disabled: s.num_bikes_disabled,
                installed: s.is_installed === 1,
                renting: s.is_renting === 1,
                returning: s.is_returning === 1,
              }))
            : parse(z.array(status30), e.data.stations).map((s) => ({
                ...s,
                available: s.num_vehicles_available,
                disabled: s.num_vehicles_disabled,
                installed: s.is_installed,
                renting: s.is_renting,
                returning: s.is_returning,
              }));
        const now = Date.now();
        const rows = source.map((s) => {
          const reported = time(s.last_reported),
            age = Math.max(0, (now - reported.ms) / 1000);
          return {
            stationId: s.station_id,
            numVehiclesAvailable: s.available,
            ...(s.disabled !== undefined ? { numVehiclesDisabled: s.disabled } : {}),
            ...(s.num_docks_available !== undefined
              ? { numDocksAvailable: s.num_docks_available }
              : {}),
            ...(s.num_docks_disabled !== undefined
              ? { numDocksDisabled: s.num_docks_disabled }
              : {}),
            isInstalled: s.installed,
            isRenting: s.renting,
            isReturning: s.returning,
            lastReportedUtc: reported.utc,
            stationAgeSeconds: age,
            stationStale: age > c.options.maxAgeSeconds,
            stationFutureTimestamp: reported.ms > now + 60000,
            ...(s.vehicle_types_available
              ? { vehicleTypesAvailable: s.vehicle_types_available }
              : {}),
          };
        });
        return page(rows, c.input, c.options, e);
      },
    }),
  ],
};
