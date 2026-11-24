import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const api = "https://api.fastly.com",
  rt = "https://rt.fastly.com";
const empty = z.strictObject({});
const serviceId = z.string().regex(/^[A-Za-z0-9]{1,100}$/);
const options = z.strictObject({ serviceId });
const service = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().optional(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  paused: z.boolean().optional(),
});
const metrics = z.object({
  requests: z.number().nullish(),
  hits: z.number().nullish(),
  miss: z.number().nullish(),
  pass: z.number().nullish(),
  errors: z.number().nullish(),
  bandwidth: z.number().nullish(),
  resp_body_bytes: z.number().nullish(),
  resp_header_bytes: z.number().nullish(),
  status_2xx: z.number().nullish(),
  status_3xx: z.number().nullish(),
  status_4xx: z.number().nullish(),
  status_5xx: z.number().nullish(),
  compute_requests: z.number().nullish(),
});
const historical = z.object({
  status: z.literal("success"),
  meta: z
    .object({
      from: z.string().optional(),
      to: z.string().optional(),
      by: z.string().optional(),
      region: z.string().optional(),
    })
    .optional(),
  data: z.array(metrics.extend({ start_time: z.int().nonnegative() })).max(1500),
});
const realtime = z.object({
  Timestamp: z.int().nonnegative(),
  AggregateDelay: z.int().nonnegative(),
  Data: z.array(z.object({ recorded: z.int().nonnegative(), aggregated: metrics })).max(120),
});
const historicalInput = z
  .strictObject({
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    by: z.enum(["minute", "hour", "day"]).default("hour"),
    region: z
      .enum([
        "usa",
        "europe",
        "anzac",
        "asia",
        "asia_india",
        "asia_southkorea",
        "africa_std",
        "mexico",
        "southamerica_std",
        "saudi_arabia",
      ])
      .optional(),
  })
  .refine((i) => {
    const d = Date.parse(i.to) - Date.parse(i.from);
    return (
      d > 0 &&
      d <= (i.by === "minute" ? 86400000 : i.by === "hour" ? 31 * 86400000 : 366 * 86400000)
    );
  });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Fastly returned an unexpected analytics response",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  realtime?: boolean;
  path(i: z.output<I>, o: z.output<W>): string;
  prepare?(i: z.output<I>): void;
  project?(v: unknown, i: z.output<I>, o: z.output<W>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: {
      authentication: ["static"],
      connection: true,
      apiHosts: [c.realtime ? rt : api],
    },
    input: c.input,
    options: c.options,
    output: c.output,
    example: c.example,
    errors: [
      "invalid-input",
      "fastly-api-error",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      c.prepare?.(context.input);
      const raw = await readProviderJson(
        await context.upstream.request({
          host: c.realtime ? rt : api,
          path: c.path(context.input, context.options),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      if (c.name === "fastly.stats.historical") {
        const p = z.object({ status: z.string() }).safeParse(raw);
        if (p.success && p.data.status !== "success")
          throw new ServiceError(
            502,
            "fastly-api-error",
            "Fastly could not execute the historical query",
            { upstream: "may-have-been-sent" },
          );
      }
      const p = c.output.safeParse(
        c.project ? c.project(raw, context.input, context.options) : raw,
      );
      if (!p.success) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
export const fastlyProvider: ProviderPackage = {
  id: "fastly",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "fastly.services.list",
      description:
        "List one token-visible service identity page, excluding configuration and publish keys.",
      input: z.strictObject({
        page: z.int().positive().default(1),
        perPage: z.int().min(1).max(100).default(50),
      }),
      options: empty,
      output: z.array(service),
      example: { page: 1, perPage: 50 },
      path: (i) =>
        `/service?${new URLSearchParams({ page: String(i.page), per_page: String(i.perPage) })}`,
    }),
    operation({
      name: "fastly.services.get",
      description: "Read compact metadata for the fixed service without configuration expansion.",
      input: empty,
      options,
      output: service,
      example: {},
      path: (_, o) => `/service/${o.serviceId}`,
      project: (v, _, o) => {
        const p = service.safeParse(v);
        return p.success && p.data.id === o.serviceId ? p.data : null;
      },
    }),
    operation({
      name: "fastly.stats.historical",
      description:
        "Read a bounded explicit UTC time window of completed historical CDN/cache metrics.",
      input: historicalInput,
      options,
      output: historical,
      example: { from: "2026-11-23T00:00:00Z", to: "2026-11-24T00:00:00Z", by: "hour" },
      path: (i, o) =>
        `/stats/service/${o.serviceId}?${new URLSearchParams({ from: String(Math.floor(Date.parse(i.from) / 1000)), to: String(Math.floor(Date.parse(i.to) / 1000)), by: i.by, ...(i.region === undefined ? {} : { region: i.region }) })}`,
    }),
    operation({
      name: "fastly.stats.realtime",
      description:
        "Read at most 120 recent per-second aggregate entries from the separate rt.fastly.com origin.",
      input: z.strictObject({ limit: z.int().min(1).max(120).default(60) }),
      options,
      output: realtime,
      example: { limit: 60 },
      realtime: true,
      path: (i, o) => `/v1/channel/${o.serviceId}/ts/h/limit/${i.limit}`,
      project: (v, i) => {
        const p = realtime.safeParse(v);
        return p.success && p.data.Data.length <= i.limit ? p.data : null;
      },
    }),
    operation({
      name: "fastly.stats.realtime-since",
      description:
        "Read one recent timestamp continuation; use zero for the last complete second and retain the returned Timestamp.",
      input: z.strictObject({ timestamp: z.int().nonnegative() }),
      options,
      output: realtime,
      example: { timestamp: 0 },
      realtime: true,
      path: (i, o) => `/v1/channel/${o.serviceId}/ts/${i.timestamp}`,
      prepare: (i) => {
        if (
          i.timestamp !== 0 &&
          (i.timestamp < Math.floor(Date.now() / 1000) - 120 ||
            i.timestamp > Math.floor(Date.now() / 1000))
        )
          throw new ServiceError(
            400,
            "invalid-input",
            "Realtime continuation must be zero or within the last 120 seconds; reseed with a recent snapshot",
            { upstream: "not-sent" },
          );
      },
    }),
  ],
};
