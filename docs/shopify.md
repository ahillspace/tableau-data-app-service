# Shopify Admin GraphQL

The `shopify` template and package support read-only commerce reporting through the Admin GraphQL API.
Seven named operations cover products, variants, inventory, locations, minimal order/fulfillment summaries and order counts.
Each invocation sends one fixed query with typed variables, returns one page/object and makes no automatic retry or additional request.
There is no inventory, fulfillment, shipping, order or customer mutation in the named package.

## Bind the shop and token

Replace the reserved `https://shopify.invalid` API host with the installed shop's exact `https://YOUR_SHOP.myshopify.com` origin before saving.
Set every binding's `options.shopOrigin` to the same real lowercase canonical origin.
The named option rejects wildcards, another domain, ports, paths, credentials, queries and fragments.
Use the permanent `myshopify.com` Admin API domain, not a merchant's custom storefront domain.
The generic package cannot compare dynamic shop options during registration; the native router checks each selected host against the definition's saved exact allowlist before placing its credential.
No returned URL or store name automatically widens that allowlist.

Obtain an installed-shop Admin API access token using a supported Shopify app/authorization setup, then submit it through the service's existing write-only credential API.
The template places it as `X-Shopify-Access-Token` server-side, matching the [Admin API authentication contract](https://shopify.dev/docs/api/admin-graphql/2026-10).
It does not use a Storefront token, merchant password, browser session or an app's client secret as an Admin token.
It does not implement Shopify's installation callback HMAC validation, token exchange, token refresh or app registration inside the generic OAuth engine.
Token acquisition and rotation remain the owning Shopify integration's responsibility.

Shopify's [legacy custom-app guidance](https://shopify.dev/docs/apps/build/authentication-authorization/legacy/admin-custom-apps) says new admin-created custom apps are no longer available and directs new apps to the Dev Dashboard or Shopify CLI.
Do not assume an old tutorial's “create a custom app in the store admin” path exists for a new installation.
An existing legacy app token and a token obtained through a current supported app setup can be supplied when authorized for this same shop.
If the token expires or is revoked, replace it through credential setup; the static template does not silently renew it.

Shared ownership is the default: an operator supplies one installed-shop token and deliberately chooses the definition's audience.
For a personal definition, use the existing SDK input for a separately authorized owner token:

```ts
await service.setCredential("shopify-store", { kind: "token", value: adminTokenFromSetup });
```

The service seals the credential and does not return it.
Discard setup secrets from UI state and never put tokens in app source, operation options or URLs.
A personal service connection does not create per-viewer Shopify grants; requests use the supplied token's installed-app access.
A failed personal connection never falls back to a shared one.

## Version and scopes

All named requests pin the stable quarterly `2026-10` API at `/admin/api/2026-10/graphql.json`.
They do not use `latest`, `unstable` or a version chosen by a model.
Shopify may fall forward when an API version is no longer supported; when the response supplies a different `X-Shopify-API-Version`, the named operation fails explicitly with `shopify-api-version-mismatch` so the integration can review its contract.
Plan upgrades against the [versioning schedule](https://shopify.dev/docs/api/usage/versioning).

The template's `read_products` scope metadata describes the baseline; it does not grant a static token new access.
Configure grants in the owning Shopify app/install flow and replace or reauthorize credentials according to that flow.
Use only the scopes needed by the app:

| Named workflow | Applicable read grant and limits | Primary reference |
| --- | --- | --- |
| Products and variants | `read_products`. | [Product variants](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant) |
| Variant inventory-item identity | The current InventoryItem reference allows `read_inventory` **or** `read_products`; the variant itself still needs product access. | [InventoryItem](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/InventoryItem) |
| Per-location inventory quantities | `read_inventory`. | [InventoryLevel](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/InventoryLevel) |
| Location metadata | `read_locations`, or an applicable alternative such as `read_inventory`; these are alternatives, not an all-required set. | [Location](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Location) |
| Order summaries/count | `read_orders` for the intended ordinary order workflow; older history requires approved `read_all_orders` in addition to the relevant order grant. | [Order](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order), [order count](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/ordersCount) |

The ordinary order access window is the last 60 days by default.
Do not label a filtered result/count as all-history reporting when the installed app lacks access to older orders.
The package does not request order write scopes to perform reporting or use marketplace/buyer-membership alternatives without the corresponding app use case.

Order records remain [protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data) even when direct names, addresses, email and phone fields are absent.
Applicable app/distribution approvals, granted scopes and field-level protections still apply.
This package selects no customer object, shipping/billing address, email, phone, payment transaction or tracking number.
Its response schemas also strip unexpected additional fields from the selected objects.
Minimal selection does not establish approval or bypass a protected-resource error, which can arrive with HTTP 200.

## Attach named operations

Attach needed bindings with `contractMajor: 1`, `enabled: true` and the exact shop option.
For example, save the following map, replace the reserved marker and apply `tdas definitions update shopify-store operations.json`:

```json
{
  "operations": {
    "shopify.products.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "shopOrigin": "https://shopify.invalid" }
    },
    "shopify.orders.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "shopOrigin": "https://shopify.invalid" }
    },
    "shopify.orders.count": {
      "contractMajor": 1, "enabled": true,
      "options": { "shopOrigin": "https://shopify.invalid" }
    }
  }
}
```

Preserve existing entries when replacing a definition's operations map.
All named operations require a static connection; installing a binding does not install/authorize a Shopify app or grant a scope.

| Operation | Inputs | Selected data |
| --- | --- | --- |
| `shopify.products.list` | `first`, optional `after` and Shopify `query`. | Product IDs/titles, status, vendor, product type, update time and Relay `pageInfo`. |
| `shopify.products.get` | Exact Product `id` such as `gid://shopify/Product/123`. | The same basic product metadata, or null when not returned. |
| `shopify.variants.list` | `first`, optional `after`/`query`. | Variant IDs/titles, nullable SKU, price string, parent product and tracked inventory-item identity. |
| `shopify.inventory.levels` | Exact InventoryItem `id`, `first`, optional `after`. | Inventory tracking flag and one page of location IDs/names with available, committed, incoming, on-hand and reserved quantities. |
| `shopify.locations.list` | `first`, optional `after`/`query`. | Active location IDs/names and `isActive`, without address fields. |
| `shopify.orders.list` | `first`, optional `after`/`query`. | Order IDs/numbers, timestamps/cancellation, financial/fulfillment display status and current shop-money total/currency. |
| `shopify.orders.count` | Optional `query` and bounded `limit`. | Count plus Shopify's precision indicator. |

List inputs default to 25 nodes and allow 1-100 per invocation.
Search strings are variables, never interpolated into the GraphQL document; the provider owns Shopify search grammar and interpretation.
These strings are not general GraphQL input, and the package does not let the caller add arbitrary selections or mutations.
The source contracts for [variants](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/productVariants), [inventory](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/inventoryItem), [locations](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/locations) and [orders](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/orders) describe their search/access details.

## Read a commerce page

Results have `{ outcome, httpStatus, data, errors, cost }`.
Check `outcome` even when the service capability call returns normally:

```ts
const result = await service.capability<{
  outcome: "success" | "partial" | "error";
  data: { orders: {
    nodes: ({ id: string; displayFulfillmentStatus: string } | null)[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  } | null } | null;
  errors: { message: string; code?: string; path?: (string | number)[] }[];
  cost: unknown;
}>("shopify-store", "shopify.orders.list", {
  first: 25, query: "fulfillment_status:unfulfilled",
});
if (result.outcome === "error") throw new Error("Shopify returned no successful response data");
// Surface partial errors alongside available data; do not discard valid order IDs.
const orders = result.data?.orders;
if (orders?.pageInfo.hasNextPage && orders.pageInfo.endCursor) {
  const next = await service.capability("shopify-store", "shopify.orders.list", {
    first: 25, query: "fulfillment_status:unfulfilled", after: orders.pageInfo.endCursor,
  });
}
```

Preserve the returned Relay cursor as an opaque string and continue on the same shop, operation, filter and page-size context.
It is not an independent credential or a URL to follow; each page uses the current definition's token.
The package retains `pageInfo` and rejects a claimed next page without an end cursor.
It neither follows pages automatically nor treats fewer-than-requested nodes as proof of completion.
A page can contain null nodes when GraphQL errors null part of a response.

An order's display fulfillment status is a summary, not a complete fulfillment-order assignment, shipment or tracking record.
The package does not infer shipping completion from financial status or perform fulfillment mutations.
Counts default to a 10,000 limit and preserve `precision`; `AT_LEAST` is not an exact count.
No automatic unbounded count or bulk operation is substituted.
Monetary amounts remain decimal strings with explicit currency on the selected order total; the variant price is returned as Shopify's scalar price string rather than coerced to a JavaScript number.

## Partial errors, cost and throttling

The [GraphQL Admin API](https://shopify.dev/docs/api/admin-graphql/2026-10) can return errors and partial data with HTTP 200.
Named results distinguish `success`, `partial` and `error` while preserving valid selected IDs/data and error paths.
A null entity can also be a normal successful lookup result; inspect errors rather than treating every null as a transport failure.
Known error codes such as `ACCESS_DENIED` and `THROTTLED` remain available; arbitrary provider diagnostic text is replaced by a generic message to avoid reflecting secrets or request details.
Unknown codes are omitted rather than guessed.

When supplied, `cost` retains `requestedQueryCost`, nullable `actualQueryCost` and `throttleStatus.maximumAvailable/currentlyAvailable/restoreRate`.
These are query cost points, not request counts, money or a promise of unlimited capacity.
Inspect them to decide when to schedule another explicit read or reduce the page size.
A GraphQL `THROTTLED` result is not silently retried and does not require HTTP 429 to be recognized.
An HTTP 429 instead uses the shared `provider-rate-limited` error with valid whole-seconds `Retry-After` retained.
The package does not sleep, poll, reconnect or auto-switch versions/models on the app's behalf.

## Native alternatives and verification

Use `service.fetch` for other approved Admin queries, different supported API versions or a deliberately designed bulk-reporting workflow:

```ts
const response = await service.fetch("shopify-store", "/admin/api/2026-10/graphql.json", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "query { shop { id name } }" }),
});
if (!response.ok) throw new Error(`Shopify HTTP ${response.status}`);
const originalEnvelope = await response.json();
// Native GraphQL callers still inspect originalEnvelope.errors and extensions.cost.
```

Native requests retain the provider's original status/body and manual redirect behavior; the fixed named projections do not apply to arbitrary native selections.
Additional scopes, protected-data requirements and Shopify authorization flows remain the app's responsibility.
Named operations use the shared 8 MiB decoded JSON response bound and reject malformed envelopes explicitly.
They make no writes and do not acquire tokens or broaden approved data access.

`node --test test/shopify.test.ts` verifies template/header placement with synthetic material, seven fixed query/variable contracts, exact shop/version endpoint, typed IDs/page bounds, stripped customer/address extras, Relay continuation, money/count precision, HTTP 200 partial data, cost/throttling, malformed bodies, HTTP failures and version mismatch with no retries.
Queries and selected fields were checked against the linked official `2026-10` references, which currently resolve to Shopify's latest stable reference.
These are synthetic local contract tests, not live schema execution, merchant installation, protected-data approval, scope acceptance, historical-order completeness or a real store's throttle-budget check.
No live store, real Admin token, commerce mutation or fulfillment action was used.
