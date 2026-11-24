import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.cloudflare.com/client/v4";
const empty = z.strictObject({});
const zoneId = z.string().regex(/^[a-f0-9]{32}$/);
const options = z.strictObject({ zoneId });
const zone = z.object({
  id: zoneId,
  name: z.string(),
  status: z.string(),
  paused: z.boolean().optional(),
  type: z.string().optional(),
  account: z.object({ id: z.string(), name: z.string() }).optional(),
});
const error = z.object({
  path: z.array(z.union([z.string(), z.int()])).optional(),
  extensions: z.object({ code: z.union([z.string(), z.number()]).optional() }).optional(),
});
const series = z.object({
  count: z.number().nonnegative(),
  dimensions: z.object({ datetimeHour: z.string() }),
  avg: z.object({ sampleInterval: z.number().nonnegative() }),
  sum: z.object({ edgeResponseBytes: z.number().nonnegative(), visits: z.number().nonnegative() }),
});
const graphData = z
  .object({
    viewer: z
      .object({
        zones: z
          .array(z.object({ zoneTag: zoneId, series: z.array(series).nullable() }))
          .nullable(),
      })
      .nullable(),
  })
  .nullable();
const graph = z
  .object({ data: graphData.optional(), errors: z.array(error).nullable().optional() })
  .refine((v) => v.data !== undefined || !!v.errors?.length);
const graphOutput = z.strictObject({
  outcome: z.enum(["success", "partial", "error", "unavailable"]),
  zoneId,
  data: graphData,
  errors: z.array(error),
});
const timeInput = z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime() }).refine((i) => {
  const d = Date.parse(i.to) - Date.parse(i.from);
  return d > 0 && d <= 7 * 86400000;
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Cloudflare returned an unexpected analytics response",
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
  path(i: z.output<I>, o: z.output<W>): string;
  body?(i: z.output<I>, o: z.output<W>): unknown;
  project?(v: unknown, i: z.output<I>, o: z.output<W>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true, apiHosts: [host] },
    options: c.options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "cloudflare-api-error",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const body = c.body?.(context.input, context.options);
      const v = await readProviderJson(
        await context.upstream.request({
          host,
          path: c.path(context.input, context.options),
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input, context.options) : v);
      if (!p.success) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
function rest(v: unknown) {
  const p = z.object({ success: z.boolean() }).safeParse(v);
  if (!p.success) throw invalid();
  if (!p.data.success)
    throw new ServiceError(502, "cloudflare-api-error", "Cloudflare rejected the request", {
      upstream: "may-have-been-sent",
    });
  return v;
}
export const cloudflareProvider: ProviderPackage = {
  id: "cloudflare",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "cloudflare.zones.list",
      description:
        "List one token-authorized zone metadata page without DNS or zone settings mutation.",
      input: z.strictObject({
        page: z.int().positive().default(1),
        perPage: z.int().min(1).max(50).default(50),
      }),
      options: empty,
      output: z.object({
        success: z.literal(true),
        result: z.array(zone),
        result_info: z.object({
          page: z.int(),
          per_page: z.int(),
          total_pages: z.int().optional(),
          total_count: z.int().optional(),
          count: z.int().optional(),
        }),
      }),
      example: { page: 1, perPage: 50 },
      path: (i) =>
        `/zones?${new URLSearchParams({ page: String(i.page), per_page: String(i.perPage) })}`,
      project: rest,
    }),
    operation({
      name: "cloudflare.zones.get",
      description:
        "Get the operator-bound zone's compact metadata and require the same returned ID.",
      input: empty,
      options,
      output: z.object({ success: z.literal(true), result: zone }),
      example: {},
      path: (_, o) => `/zones/${o.zoneId}`,
      project: (v, _, o) => {
        rest(v);
        const p = z.object({ result: zone }).safeParse(v);
        return p.success && p.data.result.id === o.zoneId ? v : null;
      },
    }),
    operation({
      name: "cloudflare.http.hourly",
      description:
        "Read <=7 days of sampled eyeball HTTP traffic in hourly groups for one fixed zone; preserve sampling and GraphQL partial outcomes.",
      input: timeInput,
      options,
      output: graphOutput,
      example: { from: "2026-11-23T00:00:00Z", to: "2026-11-24T00:00:00Z" },
      path: () => "/graphql",
      body: (i, o) => ({
        query:
          'query TdasHttpHourly($zoneTag: string, $start: Time, $end: Time) { viewer { zones(filter: { zoneTag: $zoneTag }) { zoneTag series: httpRequestsAdaptiveGroups(limit: 1000, orderBy: [datetimeHour_ASC], filter: {datetime_geq: $start, datetime_lt: $end, requestSource: "eyeball"}) { count dimensions { datetimeHour } avg { sampleInterval } sum { edgeResponseBytes visits } } } } }',
        variables: { zoneTag: o.zoneId, start: i.from, end: i.to },
      }),
      project: (v, _, o) => {
        const p = graph.safeParse(v);
        if (!p.success) throw invalid();
        const data = p.data.data ?? null,
          errors = p.data.errors ?? [];
        const zones = data?.viewer?.zones;
        if (zones?.some((z) => z.zoneTag !== o.zoneId)) throw invalid();
        const available = !!zones?.length && zones.every((z) => z.series !== null);
        return {
          zoneId: o.zoneId,
          data,
          errors,
          outcome: errors.length
            ? available
              ? "partial"
              : "error"
            : available
              ? "success"
              : "unavailable",
        };
      },
    }),
  ],
};
