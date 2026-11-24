import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { shopifyApiVersion, shopifyProvider } from "../src/extensions/shopify/operations.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/shopify.json", import.meta.url), "utf8"),
);
const options = { shopOrigin: "https://fixture-store.myshopify.com" };
const op = (name: string) => {
  const result = shopifyProvider.operations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
};
const pageInfo = { hasNextPage: false, endCursor: null };
const cost = {
  requestedQueryCost: 20,
  actualQueryCost: 4,
  throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 996, restoreRate: 50 },
};
const product = {
  id: "gid://shopify/Product/1",
  title: "Report",
  status: "ACTIVE",
  vendor: "Example",
  productType: "Digital",
  updatedAt: "2026-11-01T00:00:00Z",
};
const response = (value: unknown, status = 200, headers: [string, string][] = []) => ({
  status,
  headers,
  body: Readable.from([JSON.stringify(value)]),
});
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (request: ProviderRequest) => void,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        capture?.(request);
        return response(value, 200, [["X-Shopify-API-Version", shopifyApiVersion]]);
      },
    },
  });
}

test("Shopify template validates exact-shop static header placement and package registration", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://shopify.invalid"]);
  new Extensions({ providerPackages: [shopifyProvider] });
  const outgoing = { target: "/admin/api/2026-10/graphql.json", headers: [] as [string, string][] };
  placeCredential(outgoing, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic-admin-token" },
  });
  assert.deepEqual(outgoing.headers, [["X-Shopify-Access-Token", "synthetic-admin-token"]]);
  for (const shopOrigin of [
    "https://evil.example.com",
    "https://fixture-store.myshopify.com.evil.example.com",
    "https://fixture-store.myshopify.com/",
    "https://user@fixture-store.myshopify.com",
    "https://*.myshopify.com",
  ])
    assert.equal(op("shopify.products.list").options.safeParse({ shopOrigin }).success, false);
  assert.equal(
    op("shopify.inventory.levels").input.safeParse({ id: "gid://shopify/Product/1" }).success,
    false,
  );
  assert.equal(op("shopify.products.list").input.safeParse({ first: 101 }).success, false);
});

test("Shopify's seven fixed read documents send variable-only requests to the stable endpoint", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (request: ProviderRequest) => requests.push(request);
  await invoke(
    "shopify.products.list",
    { first: 10, after: "opaque+/=", query: "status:active" },
    {
      data: {
        products: { nodes: [product], pageInfo: { hasNextPage: true, endCursor: "next-opaque" } },
      },
      extensions: { cost },
    },
    capture,
  );
  await invoke(
    "shopify.products.get",
    { id: "gid://shopify/Product/1" },
    { data: { product } },
    capture,
  );
  await invoke(
    "shopify.variants.list",
    { query: "product_id:1" },
    {
      data: {
        productVariants: {
          nodes: [
            {
              id: "gid://shopify/ProductVariant/1",
              title: "Default",
              sku: null,
              price: "12.50",
              product: { id: product.id, title: product.title },
              inventoryItem: { id: "gid://shopify/InventoryItem/1", tracked: true },
            },
          ],
          pageInfo,
        },
      },
    },
    capture,
  );
  await invoke(
    "shopify.inventory.levels",
    { id: "gid://shopify/InventoryItem/1" },
    {
      data: {
        inventoryItem: {
          id: "gid://shopify/InventoryItem/1",
          tracked: true,
          inventoryLevels: {
            nodes: [
              {
                id: "level",
                location: { id: "gid://shopify/Location/1", name: "Warehouse" },
                quantities: [{ name: "available", quantity: 42 }],
              },
            ],
            pageInfo,
          },
        },
      },
    },
    capture,
  );
  await invoke(
    "shopify.locations.list",
    {},
    {
      data: {
        locations: {
          nodes: [{ id: "gid://shopify/Location/1", name: "Warehouse", isActive: true }],
          pageInfo,
        },
      },
    },
    capture,
  );
  const order = {
    id: "gid://shopify/Order/1",
    name: "#1001",
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    cancelledAt: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED",
    currentTotalPriceSet: { shopMoney: { amount: "12.50", currencyCode: "USD" } },
  };
  const orders = await invoke(
    "shopify.orders.list",
    { query: "fulfillment_status:unfulfilled" },
    {
      data: {
        orders: {
          nodes: [
            {
              ...order,
              customer: { email: "not-selected@example.com" },
              shippingAddress: { address1: "not-selected" },
            },
          ],
          pageInfo,
        },
      },
    },
    capture,
  );
  assert.deepEqual(orders, {
    outcome: "success",
    httpStatus: 200,
    data: { orders: { nodes: [order], pageInfo } },
    errors: [],
    cost: null,
  });
  assert.deepEqual(
    await invoke(
      "shopify.orders.count",
      { query: "status:open" },
      { data: { ordersCount: { count: 10000, precision: "AT_LEAST" } } },
      capture,
    ),
    {
      outcome: "success",
      httpStatus: 200,
      data: { ordersCount: { count: 10000, precision: "AT_LEAST" } },
      errors: [],
      cost: null,
    },
  );
  assert.equal(requests.length, 7);
  assert.ok(
    requests.every(
      (request) =>
        request.host === options.shopOrigin &&
        request.path === "/admin/api/2026-10/graphql.json" &&
        request.method === "POST",
    ),
  );
  const first = JSON.parse(String(requests[0]!.body));
  assert.deepEqual(first.variables, { first: 10, after: "opaque+/=", query: "status:active" });
  assert.ok(!first.query.includes("opaque+/="));
  for (const request of requests) {
    const document = JSON.parse(String(request.body)).query as string;
    assert.match(document, /^query DataApp/);
    assert.doesNotMatch(
      document,
      /\bmutation\b|shippingAddress|billingAddress|trackingInfo|\bcustomer\b|\bemail\b|\bphone\b/,
    );
  }
});

test("Shopify HTTP200 partial data retains useful IDs, Relay cursor and cost while redacting arbitrary messages", async () => {
  const data = {
    products: { nodes: [product, null], pageInfo: { hasNextPage: true, endCursor: "next" } },
  };
  assert.deepEqual(
    await invoke(
      "shopify.products.list",
      {},
      {
        data,
        errors: [
          {
            message: "private synthetic-admin-token",
            path: ["products", "nodes", 1],
            extensions: { code: "ACCESS_DENIED" },
          },
        ],
        extensions: { cost },
      },
    ),
    {
      outcome: "partial",
      httpStatus: 200,
      data,
      errors: [
        {
          message: "Shopify reported a GraphQL error",
          path: ["products", "nodes", 1],
          code: "ACCESS_DENIED",
        },
      ],
      cost,
    },
  );
  assert.deepEqual(
    await invoke("shopify.products.get", { id: product.id }, { data: { product: null } }),
    { outcome: "success", httpStatus: 200, data: { product: null }, errors: [], cost: null },
  );
});

test("Shopify GraphQL throttling is an explicit error result with cost, not an automatic retry", async () => {
  let calls = 0;
  const operation = op("shopify.products.list");
  const throttleCost = {
    requestedQueryCost: 20,
    actualQueryCost: null,
    throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 1, restoreRate: 50 },
  };
  const result = await operation.run({
    input: operation.input.parse({}),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        calls++;
        return response({
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
          extensions: { cost: throttleCost },
        });
      },
    },
  });
  assert.deepEqual(result, {
    outcome: "error",
    httpStatus: 200,
    data: null,
    errors: [{ message: "Shopify reported a GraphQL error", code: "THROTTLED" }],
    cost: throttleCost,
  });
  assert.equal(calls, 1);
});

test("Shopify HTTP, malformed success and API fall-forward responses fail once without retry", async () => {
  for (const [status, value, headers, code] of [
    [403, { error: "private" }, [], "provider-http-error"],
    [429, { errors: [] }, [["Retry-After", "8"]], "provider-rate-limited"],
    [200, { data: { products: { nodes: [] } } }, [], "provider-invalid-response"],
    [
      200,
      { data: { products: { nodes: [], pageInfo } } },
      [["x-shopify-api-version", "2027-01"]],
      "shopify-api-version-mismatch",
    ],
  ] as const) {
    let calls = 0;
    const operation = op("shopify.products.list");
    await assert.rejects(
      operation.run({
        input: operation.input.parse({}),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(
              value,
              status,
              headers.map(([name, value]) => [name, value]),
            );
          },
        },
      }),
      { code },
    );
    assert.equal(calls, 1);
  }
});
