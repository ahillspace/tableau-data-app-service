import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

export const shopifyApiVersion = "2026-10";
const options = z.strictObject({
  shopOrigin: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/),
});
const page = {
  first: z.int().min(1).max(100).default(25),
  after: z.string().min(1).max(16384).optional(),
};
const search = { ...page, query: z.string().max(4096).optional() };
const gid = (type: string) => z.string().regex(new RegExp(`^gid://shopify/${type}/[1-9][0-9]*$`));
const pageInfo = z
  .object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
  .refine((value) => !value.hasNextPage || !!value.endCursor, "A next page requires an end cursor");
const pageFields = "pageInfo { hasNextPage endCursor }";
const connection = <T extends z.ZodType>(item: T) =>
  z.object({ nodes: z.array(item.nullable()), pageInfo });
const product = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  vendor: z.string(),
  productType: z.string(),
  updatedAt: z.string(),
});
const productFields = "id title status vendor productType updatedAt";
const variant = z.object({
  id: z.string(),
  title: z.string(),
  sku: z.string().nullable(),
  price: z.string(),
  product: z.object({ id: z.string(), title: z.string() }),
  inventoryItem: z.object({ id: z.string(), tracked: z.boolean() }),
});
const location = z.object({ id: z.string(), name: z.string(), isActive: z.boolean() });
const money = z.object({ amount: z.string(), currencyCode: z.string() });
const order = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  cancelledAt: z.string().nullable(),
  displayFinancialStatus: z.string().nullable(),
  displayFulfillmentStatus: z.string(),
  currentTotalPriceSet: z.object({ shopMoney: money }),
});
const cost = z.object({
  requestedQueryCost: z.number().nonnegative().nullable().optional(),
  actualQueryCost: z.number().nonnegative().nullable().optional(),
  throttleStatus: z
    .object({
      maximumAvailable: z.number().nonnegative(),
      currentlyAvailable: z.number().nonnegative(),
      restoreRate: z.number().nonnegative(),
    })
    .optional(),
});
const safeCodes = new Set([
  "ACCESS_DENIED",
  "THROTTLED",
  "INTERNAL_SERVER_ERROR",
  "MAX_COST_EXCEEDED",
  "SHOP_INACTIVE",
  "GRAPHQL_VALIDATION_FAILED",
]);
const wire = z.object({
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        path: z.array(z.union([z.string(), z.int().nonnegative()])).optional(),
        extensions: z.object({ code: z.string().optional() }).optional(),
      }),
    )
    .min(1)
    .optional(),
  extensions: z.object({ cost: cost.optional() }).optional(),
});
const apiErrors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "shopify-api-version-mismatch",
];
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Shopify returned an unexpected GraphQL response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, D extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  data: D;
  document: string;
  example: z.JSONType;
}) {
  const output = z.strictObject({
    outcome: z.enum(["success", "partial", "error"]),
    httpStatus: z.int(),
    data: config.data.nullable(),
    errors: z.array(
      z.strictObject({
        message: z.string(),
        code: z.string().optional(),
        path: z.array(z.union([z.string(), z.int()])).optional(),
      }),
    ),
    cost: cost.nullable(),
  });
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    options,
    input: config.input,
    output,
    example: config.example,
    errors: apiErrors,
    async run(context) {
      const response = await context.upstream.request({
        host: context.options.shopOrigin,
        path: `/admin/api/${shopifyApiVersion}/graphql.json`,
        method: "POST",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({ query: config.document, variables: context.input }),
      });
      const actual = response.headers.find(
        ([key]) => key.toLowerCase() === "x-shopify-api-version",
      )?.[1];
      if (actual && actual !== shopifyApiVersion) {
        response.body.destroy();
        throw new ServiceError(
          502,
          "shopify-api-version-mismatch",
          "Shopify served another API version; review the pinned contract before continuing",
          { upstream: "may-have-been-sent" },
        );
      }
      const raw = await (response.status === 400
        ? readProviderJsonBody(response)
        : readProviderJson(response));
      const parsed = wire.safeParse(raw);
      if (!parsed.success) throw invalid();
      const issues = parsed.data.errors ?? [];
      if (response.status === 400 && issues.length === 0) throw invalid();
      let data: z.input<D> | null = null;
      if (parsed.data.data !== undefined && parsed.data.data !== null) {
        const projected = config.data.safeParse(parsed.data.data);
        if (!projected.success) throw invalid();
        data = projected.data as z.input<D>;
      }
      if (data === null && !issues.length) throw invalid();
      return {
        outcome: issues.length
          ? data === null
            ? ("error" as const)
            : ("partial" as const)
          : ("success" as const),
        httpStatus: response.status,
        data,
        errors: issues.map((issue) => ({
          message: "Shopify reported a GraphQL error",
          ...(issue.extensions?.code && safeCodes.has(issue.extensions.code)
            ? { code: issue.extensions.code }
            : {}),
          ...(issue.path ? { path: issue.path } : {}),
        })),
        cost: parsed.data.extensions?.cost ?? null,
      };
    },
  });
}
export const shopifyProvider: ProviderPackage = {
  id: "shopify",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "shopify.products.list",
      description: "Read one product catalog page without customer data",
      input: z.strictObject(search),
      data: z.object({ products: connection(product).nullable() }),
      document: `query DataAppProducts($first:Int!,$after:String,$query:String){ products(first:$first,after:$after,query:$query){ nodes{${productFields}} ${pageFields} } }`,
      example: { first: 25, query: "status:active" },
    }),
    operation({
      name: "shopify.products.get",
      description: "Read basic catalog metadata for one exact Shopify product GID",
      input: z.strictObject({ id: gid("Product") }),
      data: z.object({ product: product.nullable() }),
      document: `query DataAppProduct($id:ID!){ product(id:$id){${productFields}} }`,
      example: { id: "gid://shopify/Product/123" },
    }),
    operation({
      name: "shopify.variants.list",
      description: "Read one variant page with price, SKU and inventory-item identity",
      input: z.strictObject(search),
      data: z.object({ productVariants: connection(variant).nullable() }),
      document: `query DataAppVariants($first:Int!,$after:String,$query:String){ productVariants(first:$first,after:$after,query:$query){nodes{id title sku price product{id title} inventoryItem{id tracked}} ${pageFields}} }`,
      example: { first: 25, query: "product_id:123" },
    }),
    operation({
      name: "shopify.inventory.levels",
      description: "Read one inventory item's per-location quantity page",
      input: z.strictObject({ ...page, id: gid("InventoryItem") }),
      data: z.object({
        inventoryItem: z
          .object({
            id: z.string(),
            tracked: z.boolean(),
            inventoryLevels: connection(
              z.object({
                id: z.string(),
                location: z.object({ id: z.string(), name: z.string() }),
                quantities: z.array(z.object({ name: z.string(), quantity: z.int() })),
              }),
            ),
          })
          .nullable(),
      }),
      document: `query DataAppInventory($id:ID!,$first:Int!,$after:String){inventoryItem(id:$id){id tracked inventoryLevels(first:$first,after:$after){nodes{id location{id name} quantities(names:["available","committed","incoming","on_hand","reserved"]){name quantity}} ${pageFields}}}}`,
      example: { id: "gid://shopify/InventoryItem/123", first: 25 },
    }),
    operation({
      name: "shopify.locations.list",
      description: "Read one active location page without street/address details",
      input: z.strictObject(search),
      data: z.object({ locations: connection(location).nullable() }),
      document: `query DataAppLocations($first:Int!,$after:String,$query:String){locations(first:$first,after:$after,query:$query){nodes{id name isActive} ${pageFields}}}`,
      example: { first: 25 },
    }),
    operation({
      name: "shopify.orders.list",
      description:
        "Read one minimal order/fulfillment-summary page without customer, address or tracking fields",
      input: z.strictObject(search),
      data: z.object({ orders: connection(order).nullable() }),
      document: `query DataAppOrders($first:Int!,$after:String,$query:String){orders(first:$first,after:$after,query:$query){nodes{id name createdAt updatedAt cancelledAt displayFinancialStatus displayFulfillmentStatus currentTotalPriceSet{shopMoney{amount currencyCode}}} ${pageFields}}}`,
      example: { first: 25, query: "fulfillment_status:unfulfilled" },
    }),
    operation({
      name: "shopify.orders.count",
      description: "Read an order count with explicit precision and a bounded count limit",
      input: z.strictObject({
        query: z.string().max(4096).optional(),
        limit: z.int().min(1).max(10000).default(10000),
      }),
      data: z.object({
        ordersCount: z.object({ count: z.int().nonnegative(), precision: z.string() }).nullable(),
      }),
      document: `query DataAppOrderCount($query:String,$limit:Int){ordersCount(query:$query,limit:$limit){count precision}}`,
      example: { query: "status:open", limit: 10000 },
    }),
  ],
};
