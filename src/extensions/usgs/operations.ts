import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://earthquake.usgs.gov";
const api = "/fdsnws/event/1";
const latitude = z.number().min(-90).max(90);
const region = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("box"),
      minLatitude: latitude,
      maxLatitude: latitude,
      minLongitude: z.number().min(-360).max(360),
      maxLongitude: z.number().min(-360).max(360),
    }),
    z.strictObject({
      kind: z.literal("radius"),
      latitude,
      longitude: z.number().min(-180).max(180),
      radiusKm: z.number().positive().max(20001.6),
    }),
  ])
  .refine(
    (r) =>
      r.kind !== "box" ||
      (r.minLatitude <= r.maxLatitude &&
        r.minLongitude <= r.maxLongitude &&
        r.maxLongitude - r.minLongitude <= 360),
    "Provide an ordered geographic box of at most 360 degrees longitude",
  );
const time = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const label = z.string().min(1).max(128);
const selection = {
  startTime: time,
  endTime: time,
  region: region.optional(),
  minMagnitude: z.number().optional(),
  maxMagnitude: z.number().optional(),
  minDepthKm: z.number().optional(),
  maxDepthKm: z.number().optional(),
  catalog: label.optional(),
  contributor: label.optional(),
  eventType: label.optional(),
  updatedAfter: time.optional(),
};
type Selection = z.output<z.ZodObject<typeof selection>>;
function ordered(s: Selection) {
  return (
    Date.parse(s.startTime) <= Date.parse(s.endTime) &&
    (s.minMagnitude === undefined ||
      s.maxMagnitude === undefined ||
      s.minMagnitude <= s.maxMagnitude) &&
    (s.minDepthKm === undefined || s.maxDepthKm === undefined || s.minDepthKm <= s.maxDepthKm)
  );
}
function filters(s: Selection) {
  const q = new URLSearchParams({ format: "geojson", starttime: s.startTime, endtime: s.endTime });
  const area = s.region;
  const values = {
    minmagnitude: s.minMagnitude,
    maxmagnitude: s.maxMagnitude,
    mindepth: s.minDepthKm,
    maxdepth: s.maxDepthKm,
    catalog: s.catalog,
    contributor: s.contributor,
    eventtype: s.eventType,
    updatedafter: s.updatedAfter,
    ...(area?.kind === "box"
      ? {
          minlatitude: area.minLatitude,
          maxlatitude: area.maxLatitude,
          minlongitude: area.minLongitude,
          maxlongitude: area.maxLongitude,
        }
      : {}),
    ...(area?.kind === "radius"
      ? { latitude: area.latitude, longitude: area.longitude, maxradiuskm: area.radiusKm }
      : {}),
  };
  for (const [key, v] of Object.entries(values)) if (v !== undefined) q.set(key, String(v));
  return q;
}
const number = z.number().nullable().optional();
const text = z.string().nullable().optional();
const properties = z.object({
  mag: number,
  place: text,
  time: z.int(),
  updated: z.int(),
  tz: number,
  felt: number,
  cdi: number,
  mmi: number,
  alert: text,
  status: text,
  tsunami: number,
  sig: number,
  net: text,
  code: text,
  ids: text,
  sources: text,
  types: text,
  nst: number,
  dmin: number,
  rms: number,
  gap: number,
  magType: text,
  type: text,
  title: text,
});
const feature = z.object({
  type: z.literal("Feature"),
  id: z.string(),
  properties,
  geometry: z
    .object({
      type: z.literal("Point"),
      coordinates: z.tuple([z.number(), z.number(), z.number()]),
    })
    .nullable(),
});
const collection = z.object({
  type: z.literal("FeatureCollection"),
  metadata: z.object({
    generated: z.int(),
    title: z.string(),
    status: z.literal(200),
    api: z.string().optional(),
    count: z.int().nonnegative().optional(),
    offset: z.int().optional(),
    limit: z.int().optional(),
  }),
  bbox: z.array(z.number()).length(6).optional(),
  features: z.array(feature),
});
const options = z.strictObject({});
const sample = { startTime: "2024-01-01", endTime: "2024-01-02", minMagnitude: 5 };
function get<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  description: string,
  input: I,
  output: O,
  example: z.JSONType,
  path: (s: z.output<I>) => string,
) {
  return defineOperation({
    name: "usgs." + name,
    description,
    input,
    output,
    options,
    example,
    contractMajor: 1,
    requirements: { apiHosts: [host], authentication: ["none"] },
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-response-too-large",
      "provider-invalid-response",
    ],
    async run({ input, upstream }) {
      const value = await readProviderJson(
        await upstream.request({
          method: "GET",
          path: path(input),
          host,
          headers: [["accept", "application/json"]],
        }),
      );
      const parsed = output.safeParse(value);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "USGS returned an unexpected earthquake response",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data as z.input<O>;
    },
  });
}
export const usgsProvider: ProviderPackage = {
  id: "usgs",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    get(
      "catalog.options",
      "Get the recognized catalogs, contributors, event types, magnitude types and product types.",
      options,
      z.object({
        catalogs: z.array(z.string()),
        contributors: z.array(z.string()),
        producttypes: z.array(z.string()),
        eventtypes: z.array(z.string()),
        magnitudetypes: z.array(z.string()),
      }),
      {},
      () => api + "/application.json",
    ),
    get(
      "earthquakes.count",
      "Count events matching a time window with optional geographic, depth, magnitude and catalog filters.",
      z.strictObject(selection).refine(ordered, "Choose ordered time, magnitude and depth bounds"),
      z.object({ count: z.int().nonnegative(), maxAllowed: z.int().positive() }),
      sample,
      (s) => api + "/count?" + filters(s),
    ),
    get(
      "earthquakes.query",
      "Read one bounded GeoJSON page with event IDs, coordinates, depth and observed event revisions.",
      z
        .strictObject({
          ...selection,
          limit: z.int().min(1).max(1000).default(100),
          offset: z.int().min(1).default(1),
          orderBy: z.enum(["time", "time-asc", "magnitude", "magnitude-asc"]).default("time"),
        })
        .refine(ordered, "Choose ordered time, magnitude and depth bounds"),
      collection,
      { ...sample, limit: 5 },
      (s) => {
        const q = filters(s);
        q.set("limit", String(s.limit));
        q.set("offset", String(s.offset));
        q.set("orderby", s.orderBy);
        return api + "/query?" + q;
      },
    ),
    get(
      "earthquakes.get",
      "Read the current catalog event by ID, including its observed time and latest update.",
      z.strictObject({ eventId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
      feature,
      { eventId: "us6000m0yg" },
      (s) => api + "/query?" + new URLSearchParams({ format: "geojson", eventid: s.eventId }),
    ),
    get(
      "feeds.recent",
      "Read a USGS real-time GeoJSON summary feed for the selected threshold and interval.",
      z.strictObject({
        threshold: z.enum(["all", "1.0", "2.5", "4.5", "significant"]),
        period: z.enum(["hour", "day", "week", "month"]),
      }),
      collection,
      { threshold: "significant", period: "day" },
      (s) => "/earthquakes/feed/v1.0/summary/" + s.threshold + "_" + s.period + ".geojson",
    ),
  ],
};
