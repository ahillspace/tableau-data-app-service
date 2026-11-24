import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  apiBase: z.string().regex(/^https:\/\/api\.bigcommerce\.com\/stores\/[a-z0-9]{2,64}$/),
  catalogCurrency: z.string().regex(/^[A-Z]{3}$/),
});
const page = {
  page: z.int().min(1).max(1000).default(1),
  limit: z.int().min(1).max(100).default(25),
};
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const order = z.object({
  id: z.int(),
  status_id: z.int(),
  status: z.string(),
  date_created: z.string(),
  date_modified: z.string(),
  currency_code: z.string(),
  default_currency_code: z.string(),
  store_default_currency_code: z.string().optional(),
  currency_exchange_rate: decimal.optional(),
  store_default_to_transactional_exchange_rate: decimal.optional(),
  total_inc_tax: decimal,
  total_ex_tax: decimal,
  total_tax: decimal,
  refunded_amount: decimal,
  items_total: z.int().optional(),
  items_shipped: z.int().optional(),
  channel_id: z.int().optional(),
});
const product = z.object({
  id: z.int(),
  name: z.string(),
  sku: z.string(),
  type: z.string(),
  price: z.number(),
  cost_price: z.number().optional(),
  sale_price: z.number().optional(),
  inventory_level: z.int(),
  inventory_warning_level: z.int().optional(),
  inventory_tracking: z.string(),
  is_visible: z.boolean(),
  date_modified: z.string(),
});
const refund = z.object({
  id: z.int(),
  order_id: z.int(),
  created: z.string(),
  payments: z
    .array(
      z.object({
        id: z.int(),
        provider_id: z.string(),
        offline: z.boolean(),
        is_declined: z.boolean(),
      }),
    )
    .optional(),
});
const pagination = z.object({
  total: z.int().nonnegative(),
  count: z.int().nonnegative(),
  per_page: z.int().positive(),
  current_page: z.int().positive(),
  total_pages: z.int().nonnegative(),
});
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["header"] as const,
  connection: true,
};
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "BigCommerce returned an unexpected reporting page",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
const date = z.iso.datetime({ offset: true });
export const bigcommerceProvider: ProviderPackage = {
  id: "bigcommerce",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "bigcommerce.orders.list",
      contractMajor: 1,
      description:
        "One compact order-summary page within an explicit <=366-day created-date interval; no customer/address fields.",
      requirements,
      options,
      input: z
        .strictObject({
          ...page,
          createdAfter: date,
          createdBefore: date,
          statusId: z.int().nonnegative().optional(),
        })
        .refine(
          (i) =>
            Date.parse(i.createdBefore) >= Date.parse(i.createdAfter) &&
            Date.parse(i.createdBefore) - Date.parse(i.createdAfter) < 366 * 86400000,
        ),
      output: z.object({
        orders: z.array(order).max(100),
        nextPage: z.int().nullable(),
        hasMorePossible: z.boolean(),
        pageLimitReached: z.boolean(),
      }),
      example: {
        createdAfter: "2025-01-01T00:00:00Z",
        createdBefore: "2025-01-31T23:59:59Z",
        page: 1,
        limit: 25,
      },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          limit: String(i.limit),
          sort: "id:asc",
          min_date_created: i.createdAfter,
          max_date_created: i.createdBefore,
          ...(i.statusId !== undefined ? { status_id: String(i.statusId) } : {}),
        });
        const rows = parse(
          z.array(order).max(i.limit),
          await readProviderJson(
            await c.upstream.request({
              host: c.options.apiBase,
              path: `/v2/orders?${q}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        return {
          orders: rows,
          hasMorePossible: rows.length === i.limit,
          nextPage: rows.length === i.limit && i.page < 1000 ? i.page + 1 : null,
          pageLimitReached: rows.length === i.limit && i.page === 1000,
        };
      },
    }),
    defineOperation({
      name: "bigcommerce.products.list",
      contractMajor: 1,
      description:
        "One fixed-projection catalog/inventory page; catalog currency is explicit operator configuration.",
      requirements,
      options,
      input: z.strictObject(page),
      output: z.object({
        products: z.array(product).max(100),
        catalogCurrency: z.string(),
        pagination,
        nextPage: z.int().nullable(),
        pageLimitReached: z.boolean(),
      }),
      example: { page: 1, limit: 25 },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          limit: String(i.limit),
          sort: "id",
          direction: "asc",
          include_fields:
            "id,name,sku,type,price,cost_price,sale_price,inventory_level,inventory_warning_level,inventory_tracking,is_visible,date_modified",
        });
        const p = parse(
          z.object({ data: z.array(product).max(i.limit), meta: z.object({ pagination }) }),
          await readProviderJson(
            await c.upstream.request({
              host: c.options.apiBase,
              path: `/v3/catalog/products?${q}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        const m = p.meta.pagination;
        if (m.current_page !== i.page || m.per_page !== i.limit || m.count !== p.data.length)
          invalid();
        return {
          products: p.data,
          catalogCurrency: c.options.catalogCurrency,
          pagination: m,
          nextPage: m.current_page < m.total_pages && i.page < 1000 ? i.page + 1 : null,
          pageLimitReached: m.current_page < m.total_pages && i.page === 1000,
        };
      },
    }),
    defineOperation({
      name: "bigcommerce.refunds.list",
      contractMajor: 1,
      description:
        "One order-bound refund processing-status page; omits reasons/payment identifiers/amounts lacking independent currency context.",
      requirements,
      options,
      input: z.strictObject({ ...page, orderId: z.int().positive() }),
      output: z.object({
        refunds: z.array(refund).max(100),
        hasMorePossible: z.boolean(),
        nextPage: z.int().nullable(),
        pageLimitReached: z.boolean(),
      }),
      example: { orderId: 100, page: 1, limit: 25 },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          limit: String(i.limit),
          "order_id:in": String(i.orderId),
        });
        const p = parse(
          z.object({ data: z.array(refund).max(i.limit), meta: z.object({}) }),
          await readProviderJson(
            await c.upstream.request({
              host: c.options.apiBase,
              path: `/v3/orders/payment_actions/refunds?${q}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (p.data.some((r) => r.order_id !== i.orderId)) invalid();
        return {
          refunds: p.data,
          hasMorePossible: p.data.length === i.limit,
          nextPage: p.data.length === i.limit && i.page < 1000 ? i.page + 1 : null,
          pageLimitReached: p.data.length === i.limit && i.page === 1000,
        };
      },
    }),
  ],
};
