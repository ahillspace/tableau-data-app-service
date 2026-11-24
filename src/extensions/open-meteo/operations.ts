import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  access: z.enum(["free-noncommercial", "customer"]).default("free-noncommercial"),
});
const coordinates = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
};
const variable = z.enum([
  "temperature_2m",
  "relative_humidity_2m",
  "precipitation",
  "wind_speed_10m",
  "weather_code",
]);
const common = {
  ...coordinates,
  hourly: z.array(variable).min(1).max(5),
  temperatureUnit: z.enum(["celsius", "fahrenheit"]).default("celsius"),
  windSpeedUnit: z.enum(["kmh", "ms", "mph", "kn"]).default("kmh"),
  precipitationUnit: z.enum(["mm", "inch"]).default("mm"),
};
const weather = z.object({
  latitude: z.number(),
  longitude: z.number(),
  elevation: z.number(),
  timezone: z.string(),
  timezone_abbreviation: z.string(),
  utc_offset_seconds: z.number(),
  hourly_units: z.record(z.string(), z.string()),
  hourly: z.record(z.string(), z.array(z.union([z.string(), z.number(), z.null()])).max(24 * 31)),
});
const geocode = z.object({
  results: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        country: z.string().optional(),
        country_code: z.string().optional(),
        admin1: z.string().optional(),
        timezone: z.string().optional(),
      }),
    )
    .max(20)
    .default([]),
});
function op<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  output: O;
  service: "api" | "archive-api" | "geocoding-api";
  path: string;
  example: z.JSONType;
  query(i: z.output<I>): Record<string, string>;
  validate?(v: z.output<O>, i: z.output<I>): boolean;
}) {
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read bounded Open-Meteo data with provider units/time axis retained; customer licensing is selected explicitly.",
    requirements: { authentication: ["none", "static"], connection: true },
    options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const host = `https://${ctx.options.access === "customer" ? "customer-" : ""}${c.service}.open-meteo.com`;
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `${c.path}?${new URLSearchParams(c.query(ctx.input))}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(raw);
      if (!p.success || (c.validate && !c.validate(p.data, ctx.input)))
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected Open-Meteo data, units or time axis",
          { upstream: "may-have-been-sent" },
        );
      return p.data as z.input<O>;
    },
  });
}
function query(i: z.output<z.ZodObject<typeof common>>) {
  return {
    latitude: String(i.latitude),
    longitude: String(i.longitude),
    hourly: i.hourly.join(","),
    temperature_unit: i.temperatureUnit,
    wind_speed_unit: i.windSpeedUnit,
    precipitation_unit: i.precipitationUnit,
    timezone: "GMT",
    timeformat: "iso8601",
  };
}
function valid(v: z.output<typeof weather>, i: { hourly: z.output<typeof variable>[] }) {
  const t = v.hourly.time;
  return (
    Array.isArray(t) &&
    t.every((x) => typeof x === "string") &&
    v.utc_offset_seconds === 0 &&
    i.hourly.every(
      (k) =>
        v.hourly_units[k] !== undefined &&
        v.hourly[k]?.length === t.length &&
        v.hourly[k]?.every((x) => x === null || typeof x === "number"),
    )
  );
}
export const openmeteoProvider: ProviderPackage = {
  id: "open-meteo",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    op({
      name: "open-meteo.forecast.hourly",
      service: "api",
      path: "/v1/forecast",
      input: z.strictObject({ ...common, forecastDays: z.int().min(1).max(7).default(3) }),
      output: weather,
      example: { latitude: 40.71, longitude: -74.01, hourly: ["temperature_2m"], forecastDays: 1 },
      query: (i) => ({ ...query(i), forecast_days: String(i.forecastDays) }),
      validate: (v, i) => valid(v, i) && (v.hourly.time?.length ?? 0) <= 24 * i.forecastDays,
    }),
    op({
      name: "open-meteo.archive.hourly",
      service: "archive-api",
      path: "/v1/archive",
      input: z
        .strictObject({ ...common, startDate: z.iso.date(), endDate: z.iso.date() })
        .refine((i) => {
          const d = Date.parse(i.endDate) - Date.parse(i.startDate);
          return d >= 0 && d < 31 * 86400000;
        }),
      output: weather,
      example: {
        latitude: 40.71,
        longitude: -74.01,
        hourly: ["temperature_2m"],
        startDate: "2026-10-01",
        endDate: "2026-10-02",
      },
      query: (i) => ({ ...query(i), start_date: i.startDate, end_date: i.endDate }),
      validate: (v, i) =>
        valid(v, i) &&
        (v.hourly.time?.length ?? 0) <=
          24 * (1 + (Date.parse(i.endDate) - Date.parse(i.startDate)) / 86400000),
    }),
    op({
      name: "open-meteo.locations.search",
      service: "geocoding-api",
      path: "/v1/search",
      input: z.strictObject({
        name: z.string().min(2).max(100),
        count: z.int().min(1).max(20).default(5),
        countryCode: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .optional(),
      }),
      output: geocode,
      example: { name: "New York", count: 5 },
      query: (i) => ({
        name: i.name,
        count: String(i.count),
        language: "en",
        format: "json",
        ...(i.countryCode ? { countryCode: i.countryCode } : {}),
      }),
      validate: (v, i) => v.results.length <= i.count,
    }),
  ],
};
