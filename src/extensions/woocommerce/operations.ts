import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage, type ProviderResponse } from "../provider.ts";

const options = z.strictObject({
  apiBase: z.url({ abort: true }).refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      /^\/(?:[A-Za-z0-9_-]+\/)*wp-json\/wc\/v3$/.test(u.pathname)
    );
  }),
  catalogCurrency: z.string().regex(/^[A-Z]{3}$/),
});
const page = {
  page: z.int().min(1).max(1000).default(1),
  perPage: z.int().min(1).max(100).default(25),
};
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const order = z.object({
  id: z.int(),
  number: z.string(),
  status: z.string(),
  currency: z.string(),
  date_created_gmt: z.string().nullable(),
  date_modified_gmt: z.string().nullable(),
  discount_total: decimal,
  discount_tax: decimal,
  shipping_total: decimal,
  shipping_tax: decimal,
  total: decimal,
  total_tax: decimal,
  prices_include_tax: z.boolean(),
  refunds: z.array(z.object({ id: z.int(), total: decimal })),
});
const product = z.object({
  id: z.int(),
  name: z.string(),
  sku: z.string(),
  type: z.string(),
  status: z.string(),
  price: z.union([decimal, z.literal("")]),
  regular_price: z.union([decimal, z.literal("")]),
  sale_price: z.union([decimal, z.literal("")]),
  on_sale: z.boolean(),
  manage_stock: z.boolean(),
  stock_quantity: z.int().nullable(),
  stock_status: z.string(),
  tax_status: z.string(),
  tax_class: z.string(),
  date_modified_gmt: z.string().nullable(),
});
const variant = product.omit({ name: true, type: true, status: true }).extend({
  status: z.string().optional(),
  manage_stock: z.union([z.boolean(), z.literal("parent")]),
});
const paging = z.object({
  page: z.int(),
  total: z.int(),
  totalPages: z.int(),
  nextPage: z.int().nullable(),
  pageLimitReached: z.boolean(),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["basic"] as const,
  connection: true,
};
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
    "WooCommerce returned an unexpected reporting page",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
function pagination(r: ProviderResponse, page: number, count: number, limit: number) {
  const get = (name: string) => {
    const a = r.headers.filter(([k]) => k.toLowerCase() === name);
    if (a.length !== 1 || !/^\d+$/.test(a[0]![1])) invalid();
    const n = Number(a[0]![1]);
    if (!Number.isSafeInteger(n)) invalid();
    return n;
  };
  const total = get("x-wp-total"),
    totalPages = get("x-wp-totalpages");
  if (count > limit || total < count || (totalPages === 0 && count !== 0)) invalid();
  return {
    page,
    total,
    totalPages,
    nextPage: page < totalPages && page < 1000 ? page + 1 : null,
    pageLimitReached: page < totalPages && page === 1000,
  };
}
const date = z.iso.datetime({ offset: true });
export const woocommerceProvider: ProviderPackage = {
  id: "woocommerce",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "woocommerce.orders.list",
      contractMajor: 1,
      description:
        "One bounded created-date order page projected to totals/currency/status/refund summaries; no contacts or addresses.",
      requirements,
      requiredApiHosts: (options) => [options.apiBase],
      options,
      input: z
        .strictObject({
          ...page,
          after: date,
          before: date,
          status: z
            .enum([
              "any",
              "pending",
              "processing",
              "on-hold",
              "completed",
              "cancelled",
              "refunded",
              "failed",
              "trash",
            ])
            .default("any"),
        })
        .refine(
          (i) =>
            Date.parse(i.before) >= Date.parse(i.after) &&
            Date.parse(i.before) - Date.parse(i.after) < 366 * 86400000,
        ),
      output: z.object({ orders: z.array(order).max(100), pagination: paging }),
      example: {
        after: "2025-01-01T00:00:00Z",
        before: "2025-01-31T23:59:59Z",
        page: 1,
        perPage: 25,
      },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          per_page: String(i.perPage),
          after: i.after,
          before: i.before,
          dates_are_gmt: "true",
          status: i.status,
          orderby: "id",
          order: "asc",
          _fields:
            "id,number,status,currency,date_created_gmt,date_modified_gmt,discount_total,discount_tax,shipping_total,shipping_tax,total,total_tax,prices_include_tax,refunds",
        });
        const r = await c.upstream.request({
          host: c.options.apiBase,
          path: `/orders?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        const rows = parse(z.array(order).max(i.perPage), await readProviderJson(r));
        return { orders: rows, pagination: pagination(r, i.page, rows.length, i.perPage) };
      },
    }),
    defineOperation({
      name: "woocommerce.products.list",
      contractMajor: 1,
      description:
        "One fixed catalog/inventory projection with operator-declared catalog currency; no links/custom metadata.",
      requirements,
      requiredApiHosts: (options) => [options.apiBase],
      options,
      input: z.strictObject(page),
      output: z.object({
        products: z.array(product).max(100),
        catalogCurrency: z.string(),
        pagination: paging,
      }),
      example: { page: 1, perPage: 25 },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          per_page: String(i.perPage),
          orderby: "id",
          order: "asc",
          _fields:
            "id,name,sku,type,status,price,regular_price,sale_price,on_sale,manage_stock,stock_quantity,stock_status,tax_status,tax_class,date_modified_gmt",
        });
        const r = await c.upstream.request({
          host: c.options.apiBase,
          path: `/products?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        const rows = parse(z.array(product).max(i.perPage), await readProviderJson(r));
        return {
          products: rows,
          catalogCurrency: c.options.catalogCurrency,
          pagination: pagination(r, i.page, rows.length, i.perPage),
        };
      },
    }),
    defineOperation({
      name: "woocommerce.variations.list",
      contractMajor: 1,
      description:
        "One product-bound variation stock/price projection; parent-managed inventory remains explicit.",
      requirements,
      requiredApiHosts: (options) => [options.apiBase],
      options,
      input: z.strictObject({ ...page, productId: z.int().positive() }),
      output: z.object({
        productId: z.int(),
        variations: z.array(variant).max(100),
        catalogCurrency: z.string(),
        pagination: paging,
      }),
      example: { productId: 100, page: 1, perPage: 25 },
      errors,
      async run(c) {
        const i = c.input;
        const q = new URLSearchParams({
          page: String(i.page),
          per_page: String(i.perPage),
          orderby: "id",
          order: "asc",
          _fields:
            "id,sku,status,price,regular_price,sale_price,on_sale,manage_stock,stock_quantity,stock_status,tax_status,tax_class,date_modified_gmt",
        });
        const r = await c.upstream.request({
          host: c.options.apiBase,
          path: `/products/${i.productId}/variations?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        const rows = parse(z.array(variant).max(i.perPage), await readProviderJson(r));
        return {
          productId: i.productId,
          variations: rows,
          catalogCurrency: c.options.catalogCurrency,
          pagination: pagination(r, i.page, rows.length, i.perPage),
        };
      },
    }),
  ],
};
