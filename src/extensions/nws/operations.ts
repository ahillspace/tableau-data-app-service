import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.weather.gov";
const options = z.strictObject({
  userAgent: z
    .string()
    .min(10)
    .max(250)
    .regex(/^[\x20-\x7e]+$/),
});
const point = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
const grid = {
  office: z.string().regex(/^[A-Z]{3}$/),
  x: z.int().nonnegative().max(9999),
  y: z.int().nonnegative().max(9999),
};
const measurement = z.object({
  value: z.number().nullable(),
  unitCode: z.string(),
  qualityControl: z.string().nullish(),
});
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
}) {
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read bounded NWS weather metadata on the fixed public API; preserve units, timestamps and unknown observations.",
    requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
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
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: c.path(ctx.input),
          method: "GET",
          headers: [
            ["user-agent", ctx.options.userAgent],
            ["accept", "application/geo+json"],
          ],
        }),
      );
      const p = c.output.safeParse(raw);
      const limit = (ctx.input as { limit?: number }).limit;
      const count = p.success ? (p.data as { features?: unknown[] }).features?.length : undefined;
      if (!p.success || (limit !== undefined && count !== undefined && count > limit))
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected National Weather Service response",
          { upstream: "may-have-been-sent" },
        );
      return p.data as z.input<O>;
    },
  });
}
export const nwsProvider: ProviderPackage = {
  id: "nws",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "nws.points.get",
      input: point,
      output: z.object({
        properties: z.object({
          gridId: z.string().regex(/^[A-Z]{3}$/),
          gridX: z.int(),
          gridY: z.int(),
          timeZone: z.string(),
          radarStation: z.string().optional(),
        }),
      }),
      example: { latitude: 38.8894, longitude: -77.0352 },
      path: (i) => `/points/${i.latitude.toFixed(4)},${i.longitude.toFixed(4)}`,
    }),
    operation({
      name: "nws.grid.forecast",
      input: z.strictObject({
        ...grid,
        units: z.enum(["us", "si"]).default("us"),
        hourly: z.boolean().default(false),
      }),
      output: z.object({
        properties: z.object({
          updated: z.string().optional(),
          units: z.string(),
          forecastGenerator: z.string(),
          generatedAt: z.string(),
          updateTime: z.string(),
          validTimes: z.string(),
          elevation: measurement,
          periods: z
            .array(
              z.object({
                number: z.int(),
                name: z.string(),
                startTime: z.string(),
                endTime: z.string(),
                isDaytime: z.boolean(),
                temperature: z.number(),
                temperatureUnit: z.string(),
                temperatureTrend: z.string().nullable(),
                probabilityOfPrecipitation: measurement,
                windSpeed: z.string(),
                windDirection: z.string(),
                shortForecast: z.string(),
                detailedForecast: z.string(),
              }),
            )
            .max(200),
        }),
      }),
      example: { office: "LWX", x: 97, y: 71, units: "us" },
      path: (i) =>
        `/gridpoints/${i.office}/${i.x},${i.y}/forecast${i.hourly ? "/hourly" : ""}?units=${i.units}`,
    }),
    operation({
      name: "nws.grid.stations",
      input: z.strictObject({ ...grid, limit: z.int().min(1).max(100).default(20) }),
      output: z.object({
        features: z
          .array(
            z.object({
              properties: z.object({
                stationIdentifier: z.string(),
                name: z.string(),
                elevation: measurement.nullish(),
                timeZone: z.string().optional(),
              }),
            }),
          )
          .max(100),
      }),
      example: { office: "LWX", x: 97, y: 71, limit: 20 },
      path: (i) => `/gridpoints/${i.office}/${i.x},${i.y}/stations?limit=${i.limit}`,
    }),
    operation({
      name: "nws.stations.latest",
      input: z.strictObject({ stationId: z.string().regex(/^[A-Z0-9_-]{3,12}$/) }),
      output: z.object({
        properties: z.object({
          timestamp: z.string(),
          textDescription: z.string(),
          temperature: measurement,
          dewpoint: measurement,
          windDirection: measurement,
          windSpeed: measurement,
          windGust: measurement,
          barometricPressure: measurement,
          seaLevelPressure: measurement,
          visibility: measurement,
          relativeHumidity: measurement,
          windChill: measurement,
          heatIndex: measurement,
        }),
      }),
      example: { stationId: "KDCA" },
      path: (i) => `/stations/${i.stationId}/observations/latest?require_qc=true`,
    }),
    operation({
      name: "nws.alerts.active",
      input: point,
      output: z.object({
        updated: z.string().optional(),
        features: z
          .array(
            z.object({
              properties: z.object({
                id: z.string(),
                areaDesc: z.string(),
                sent: z.string(),
                effective: z.string(),
                onset: z.string().nullable(),
                expires: z.string(),
                ends: z.string().nullable(),
                status: z.string(),
                messageType: z.string(),
                severity: z.string(),
                certainty: z.string(),
                urgency: z.string(),
                event: z.string(),
                headline: z.string().nullable(),
                description: z.string(),
                instruction: z.string().nullable(),
                response: z.string(),
              }),
            }),
          )
          .max(1000),
      }),
      example: { latitude: 38.8894, longitude: -77.0352 },
      path: (i) => `/alerts/active?point=${i.latitude.toFixed(4)},${i.longitude.toFixed(4)}`,
    }),
  ],
};
