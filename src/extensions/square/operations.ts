import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";
export const squareVersion = "2026-11-18";
const options = z.strictObject({
  environment: z.enum(["production", "sandbox"]),
  locationId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,100}$/)
    .optional(),
});
const locationOptions = options.refine((o) => o.locationId !== undefined);
const cursor = z.string().min(1).max(20000).optional();
const money = z.object({ amount: z.int(), currency: z.string() });
const dates = {
  beginTime: z.iso.datetime(),
  endTime: z.iso.datetime(),
  cursor,
  limit: z.int().min(1).max(100).default(50),
};
const range = z.strictObject(dates).refine((i) => {
  const d = Date.parse(i.endTime) - Date.parse(i.beginTime);
  return d > 0 && d <= 31 * 86400000;
});
const payment = z.object({
  id: z.string(),
  location_id: z.string(),
  status: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  order_id: z.string().optional(),
  amount_money: money.optional(),
  total_money: money.optional(),
  refunded_money: money.optional(),
  tip_money: money.optional(),
  source_type: z.string().optional(),
});
const refund = z.object({
  id: z.string(),
  payment_id: z.string().optional(),
  location_id: z.string(),
  status: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  amount_money: money,
});
const order = z.object({
  id: z.string(),
  location_id: z.string(),
  state: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  closed_at: z.string().optional(),
  version: z.int().optional(),
  total_money: money.optional(),
  total_tax_money: money.optional(),
  total_discount_money: money.optional(),
  total_tip_money: money.optional(),
});
const catalog = z.object({
  id: z.string(),
  type: z.string(),
  version: z.int().optional(),
  is_deleted: z.boolean().optional(),
  present_at_all_locations: z.boolean().optional(),
  present_at_location_ids: z.array(z.string()).optional(),
  absent_at_location_ids: z.array(z.string()).optional(),
  item_data: z
    .object({ name: z.string().optional(), category_id: z.string().optional() })
    .optional(),
  item_variation_data: z
    .object({
      item_id: z.string().optional(),
      name: z.string().optional(),
      sku: z.string().optional(),
      pricing_type: z.string().optional(),
      price_money: money.optional(),
    })
    .optional(),
  category_data: z.object({ name: z.string() }).optional(),
});
function op<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  row: O;
  field: string;
  example: z.JSONType;
  perLocation?: boolean;
  max?: number;
  request(
    i: z.output<I>,
    locationId: string | undefined,
  ): { path: string; method: string; body?: string };
}) {
  const output = z.object({
    results: z.array(c.row).max(c.max ?? 100),
    cursor: z.string().max(20000).nullable(),
    errors: z.array(
      z.object({ category: z.string(), code: z.string(), field: z.string().optional() }),
    ),
  });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one Square reporting response at a fixed environment/version with compact non-card/non-buyer projection and provider errors retained.",
    requirements: { authentication: ["static", "authorization_code"], connection: true },
    options: c.perLocation ? locationOptions : options,
    input: c.input,
    output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const host =
        ctx.options.environment === "production"
          ? "https://connect.squareup.com"
          : "https://connect.squareupsandbox.com";
      const request = c.request(ctx.input, ctx.options.locationId);
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          ...request,
          headers: [
            ["Square-Version", squareVersion],
            ["accept", "application/json"],
            ...(request.method === "POST"
              ? [["content-type", "application/json"] as [string, string]]
              : []),
          ],
        }),
      );
      const envelope = z
        .object({
          cursor: z.string().max(20000).optional(),
          errors: z
            .array(
              z.object({ category: z.string(), code: z.string(), field: z.string().optional() }),
            )
            .optional(),
          [c.field]: z
            .array(c.row)
            .max(c.max ?? 100)
            .optional(),
        })
        .safeParse(raw);
      if (!envelope.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected Square reporting response",
          { upstream: "may-have-been-sent" },
        );
      const e = envelope.data.errors as z.output<typeof output>["errors"] | undefined;
      const results = (envelope.data[c.field] ?? []) as z.output<O>[];
      const requestedLimit = (ctx.input as { limit?: number }).limit;
      if (
        (requestedLimit !== undefined && results.length > requestedLimit) ||
        (!envelope.data[c.field] &&
          !envelope.data.errors &&
          typeof raw === "object" &&
          raw !== null &&
          Object.keys(raw).length > 0)
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected Square result count or envelope",
          { upstream: "may-have-been-sent" },
        );
      if (
        c.perLocation &&
        results.some((r) => (r as { location_id: string }).location_id !== ctx.options.locationId)
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Square returned a different location",
          { upstream: "may-have-been-sent" },
        );
      return {
        results,
        cursor: (envelope.data.cursor as string | undefined) ?? null,
        errors: e ?? [],
      } as z.input<typeof output>;
    },
  });
}
export const squareProvider: ProviderPackage = {
  id: "square",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    op({
      name: "square.locations.list",
      input: z.strictObject({}),
      row: z.object({
        id: z.string(),
        name: z.string().optional(),
        status: z.string().optional(),
        currency: z.string().optional(),
        timezone: z.string().optional(),
        type: z.string().optional(),
      }),
      field: "locations",
      max: 1000,
      example: {},
      request: () => ({ path: "/v2/locations", method: "GET" }),
    }),
    op({
      name: "square.catalog.list",
      input: z.strictObject({ cursor }),
      row: catalog,
      field: "objects",
      example: {},
      request: (i) => ({
        path: `/v2/catalog/list?${new URLSearchParams({ types: "ITEM,ITEM_VARIATION,CATEGORY", ...(i.cursor ? { cursor: i.cursor } : {}) })}`,
        method: "GET",
      }),
    }),
    op({
      name: "square.orders.search",
      input: range,
      row: order,
      field: "orders",
      perLocation: true,
      example: { beginTime: "2026-11-01T00:00:00Z", endTime: "2026-11-02T00:00:00Z", limit: 50 },
      request: (i, location) => ({
        path: "/v2/orders/search",
        method: "POST",
        body: JSON.stringify({
          location_ids: [location],
          limit: i.limit,
          ...(i.cursor ? { cursor: i.cursor } : {}),
          query: {
            filter: {
              date_time_filter: { created_at: { start_at: i.beginTime, end_at: i.endTime } },
            },
            sort: { sort_field: "CREATED_AT", sort_order: "ASC" },
          },
        }),
      }),
    }),
    ...(
      [
        ["payments", payment],
        ["refunds", refund],
      ] as const
    ).map(([entity, row]) =>
      op({
        name: `square.${entity}.list`,
        input: range,
        row,
        field: entity,
        perLocation: true,
        example: { beginTime: "2026-11-01T00:00:00Z", endTime: "2026-11-02T00:00:00Z", limit: 50 },
        request: (i, location) => ({
          path: `/v2/${entity}?${new URLSearchParams({ begin_time: i.beginTime, end_time: i.endTime, sort_order: "ASC", location_id: location!, limit: String(i.limit), ...(i.cursor ? { cursor: i.cursor } : {}) })}`,
          method: "GET",
        }),
      }),
    ),
  ],
};
