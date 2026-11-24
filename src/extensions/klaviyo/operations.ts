import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://a.klaviyo.com/api";
export const klaviyoRevision = "2026-10-15";
const empty = z.strictObject({});
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const cursor = z.string().min(1).max(32768).optional();
const campaign = z.object({
  type: z.literal("campaign"),
  id: z.string(),
  attributes: z.object({
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    definition: z
      .object({ name: z.string().optional(), archived: z.boolean().optional() })
      .optional(),
  }),
});
const message = z.object({
  type: z.literal("campaign-message"),
  id: z.string(),
  attributes: z.object({
    created: z.string().optional(),
    updated: z.string().optional(),
    definition: z.object({ name: z.string().optional(), status: z.string().optional() }).optional(),
  }),
});
const metric = z.object({
  type: z.literal("metric"),
  id: z.string(),
  attributes: z.object({
    name: z.string(),
    created: z.string().optional(),
    updated: z.string().optional(),
    integration: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
        category: z.string().optional(),
      })
      .optional(),
  }),
});
const measurements = z.record(z.string(), z.array(z.number().nullable()));
const aggregate = z.object({
  data: z.object({
    type: z.literal("metric-aggregate"),
    id: z.string(),
    attributes: z.object({
      dates: z.array(z.string()),
      data: z.array(z.object({ dimensions: z.array(z.string()), measurements })),
    }),
  }),
});
const aggregateInput = z
  .strictObject({
    metricId: id,
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    measurements: z
      .array(z.enum(["count", "unique", "sum_value"]))
      .min(1)
      .max(3)
      .refine((a) => new Set(a).size === a.length),
    interval: z.enum(["hour", "day", "week", "month"]).default("day"),
    by: z
      .array(z.enum(["$message", "$attributed_message", "$campaign_channel", "$value_currency"]))
      .max(2)
      .default([]),
    pageSize: z.int().min(1).max(100).default(100),
  })
  .refine((i) => {
    const d = Date.parse(i.to) - Date.parse(i.from);
    return d > 0 && d <= 31 * 86400000;
  });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Klaviyo returned an unexpected reporting envelope or continuation",
    { upstream: "may-have-been-sent" },
  );
}
function badCursor() {
  return new ServiceError(
    400,
    "invalid-input",
    "Expected Klaviyo pagination for the same API resource and original fields/filters",
    { upstream: "not-sent" },
  );
}
function checked(cursor: string, path: string, query: URLSearchParams) {
  let u: URL;
  try {
    u = new URL(cursor);
  } catch {
    throw badCursor();
  }
  if (
    u.origin !== "https://a.klaviyo.com" ||
    u.pathname !== `/api${path}` ||
    u.username ||
    u.password ||
    u.hash
  )
    throw badCursor();
  for (const [k] of u.searchParams)
    if ((!query.has(k) && k !== "page[cursor]") || u.searchParams.getAll(k).length !== 1)
      throw badCursor();
  for (const [k, v] of query) if (u.searchParams.get(k) !== v) throw badCursor();
  if (!u.searchParams.get("page[cursor]")) throw badCursor();
  return path + u.search;
}
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
  query?(i: z.output<I>): URLSearchParams;
  body?(i: z.output<I>): unknown;
  item?: z.ZodType;
  expectedId?(i: z.output<I>): string;
  project?(v: unknown, i: z.output<I>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true, apiHosts: [host] },
    options: empty,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "invalid-input",
      "klaviyo-api-error",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const path = c.path(context.input),
        query = c.query?.(context.input),
        cursor = (context.input as { cursor?: string }).cursor;
      const target =
        cursor && query ? checked(cursor, path, query) : query ? `${path}?${query}` : path;
      const body = c.body?.(context.input);
      const raw = await readProviderJson(
        await context.upstream.request({
          host,
          path: target,
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/vnd.api+json"],
            ["revision", klaviyoRevision],
            ...(body === undefined
              ? []
              : [["content-type", "application/vnd.api+json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      if (z.object({ errors: z.array(z.unknown()).min(1) }).safeParse(raw).success)
        throw new ServiceError(502, "klaviyo-api-error", "Klaviyo rejected the request", {
          upstream: "may-have-been-sent",
        });
      let v = raw;
      if (c.item && query) {
        const p = z
          .object({ data: z.array(c.item), links: z.object({ next: z.string().nullable() }) })
          .safeParse(raw);
        if (!p.success) throw invalid();
        if (p.data.links.next)
          try {
            checked(p.data.links.next, path, query);
          } catch {
            throw invalid();
          }
        v = { data: p.data.data, nextCursor: p.data.links.next };
      }
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (
        !p.success ||
        (c.expectedId &&
          (p.data as { data: { id: string } }).data.id !== c.expectedId(context.input))
      )
        throw invalid();
      return p.data as z.input<O>;
    },
  });
}
const paged = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable() });
const campaignFields = "definition.name,definition.archived,created_at,updated_at";
const metricFields = "name,created,updated,integration";
export const klaviyoProvider: ProviderPackage = {
  id: "klaviyo",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "klaviyo.campaigns.list",
      description:
        "Read one current omnichannel campaign metadata page without channel filter or sends.",
      input: z.strictObject({ cursor, pageSize: z.int().min(1).max(100).default(50) }),
      output: paged(campaign),
      example: { pageSize: 50 },
      path: () => "/campaigns",
      query: (i) =>
        new URLSearchParams({
          "fields[campaign]": campaignFields,
          "page[size]": String(i.pageSize),
        }),
      item: campaign,
    }),
    operation({
      name: "klaviyo.campaigns.get",
      description:
        "Read one campaign's current definition identity, not a legacy campaign status shape.",
      input: z.strictObject({ campaignId: id }),
      output: z.object({ data: campaign }),
      example: { campaignId: "01KCAMPAIGN" },
      path: (i) => `/campaigns/${i.campaignId}`,
      query: () => new URLSearchParams({ "fields[campaign]": campaignFields }),
      expectedId: (i) => i.campaignId,
    }),
    operation({
      name: "klaviyo.campaign-messages.list",
      description:
        "Read one campaign's compact message definitions and actual message statuses without scheduling.",
      input: z.strictObject({
        campaignId: id,
        cursor,
        pageSize: z.int().min(1).max(100).default(50),
      }),
      output: paged(message),
      example: { campaignId: "01KCAMPAIGN" },
      path: () => "/campaign-messages",
      query: (i) =>
        new URLSearchParams({
          "fields[campaign-message]": "definition.name,definition.status,created,updated",
          filter: `equals(campaign.id,\"${i.campaignId}\")`,
          "page[size]": String(i.pageSize),
        }),
      item: message,
    }),
    operation({
      name: "klaviyo.metrics.list",
      description: "Discover one metric identity/integration page; no raw events or profile data.",
      input: z.strictObject({ cursor }),
      output: paged(metric),
      example: {},
      path: () => "/metrics",
      query: () => new URLSearchParams({ "fields[metric]": metricFields }),
      item: metric,
    }),
    operation({
      name: "klaviyo.metrics.get",
      description: "Read one event metric definition before querying aggregates.",
      input: z.strictObject({ metricId: id }),
      output: z.object({ data: metric }),
      example: { metricId: "AbCd12" },
      path: (i) => `/metrics/${i.metricId}`,
      query: () => new URLSearchParams({ "fields[metric]": metricFields }),
      expectedId: (i) => i.metricId,
    }),
    operation({
      name: "klaviyo.metrics.aggregate",
      description:
        "Query one bounded event-time aggregate page in UTC; not a send-date UI reporting replacement.",
      input: aggregateInput,
      output: aggregate.extend({ limitReached: z.boolean() }),
      example: {
        metricId: "AbCd12",
        from: "2026-11-01T00:00:00Z",
        to: "2026-11-24T00:00:00Z",
        measurements: ["count"],
        by: ["$message"],
      },
      path: () => "/metric-aggregates",
      body: (i) => ({
        data: {
          type: "metric-aggregate",
          attributes: {
            metric_id: i.metricId,
            measurements: i.measurements,
            interval: i.interval,
            page_size: i.pageSize,
            by: i.by,
            filter: [
              `greater-or-equal(datetime,${i.from.replace(/Z$/, "")})`,
              `less-than(datetime,${i.to.replace(/Z$/, "")})`,
            ],
            timezone: "UTC",
          },
        },
      }),
      project: (v, i) => {
        const p = aggregate.safeParse(v);
        if (!p.success || p.data.data.attributes.data.length > i.pageSize) return null;
        if (
          p.data.data.attributes.data.some(
            (row) =>
              row.dimensions.length !== i.by.length ||
              i.measurements.some(
                (key) => row.measurements[key]?.length !== p.data.data.attributes.dates.length,
              ),
          )
        )
          return null;
        return { ...p.data, limitReached: p.data.data.attributes.data.length === i.pageSize };
      },
    }),
  ],
};
