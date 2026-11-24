# Square seller reporting

The `squareProvider` package provides read-only seller location, catalog, order, payment and refund reporting.
Use `square` with binding environment production and exact `https://connect.squareup.com`, or `square-sandbox` with environment sandbox and exact `https://connect.squareupsandbox.com`.
Production and sandbox tokens/data are separate; the router's exact-host allowlist prevents a binding from reaching the other environment unless the operator explicitly configures it.
Both templates seal a separately obtained Square access token and send Bearer authorization.
No seller onboarding, payment/card collection or OAuth credential acquisition is performed by the package.
Shared ownership uses the operator-connected seller; a separately configured personal definition uses each viewer's seller connection.
The native token's authority remains broader than these optional named reads.

Every request pins `Square-Version: 2026-11-18`, verified against the [official changelog](https://developer.squareup.com/docs/changelog/connect-logs/2026-11-18).
Existing compatible authorization-code definitions can also bind these operations; scopes below describe the upstream OAuth permissions and are not claims that a static token has narrow scopes.

| Operation | Method/path | OAuth permission | Boundary |
| --- | --- | --- | --- |
| `square.locations.list` | GET `/v2/locations` | MERCHANT_PROFILE_READ | Seller's visible active/inactive location metadata |
| `square.catalog.list` | GET `/v2/catalog/list` | ITEMS_READ | ITEM, ITEM_VARIATION and CATEGORY; provider page size 100 |
| `square.orders.search` | POST `/v2/orders/search` | ORDERS_READ | One bound location, created-at window, limit up to 100 |
| `square.payments.list` | GET `/v2/payments` | PAYMENTS_READ | One bound location, explicit created-at time range |
| `square.refunds.list` | GET `/v2/refunds` | PAYMENTS_READ | One bound location, explicit created-at time range |

The official [locations](https://developer.squareup.com/reference/square/locations-api/list-locations), [catalog](https://developer.squareup.com/reference/square/catalog-api/list-catalog), [orders](https://developer.squareup.com/reference/square/orders-api/search-orders), [payments](https://developer.squareup.com/reference/square/payments-api/list-payments) and [refunds](https://developer.squareup.com/reference/square/refunds-api/list-payment-refunds) references define visibility and state semantics.
Orders search is a read-only POST, not order creation or payment.
Payments/refunds/orders require a validated locationId in the binding, and returned rows must match it.
A location ID is not access authorization; the seller token and Square determine what is visible.
Catalog reporting is seller-level and retains present_at_all_locations/present_at_location_ids/absent_at_location_ids so the app can interpret location availability correctly.
ListCatalog does not return deleted items; this package does not claim complete historical catalog coverage.
Its fixed type selection avoids new object types appearing implicitly after version changes.
Location discovery is capped at 1,000 records; it does not invent pagination for that endpoint.

```ts
// Bind payment/refund/order operations with environment and a selected locationId.
const locations = await service.capability("square", "square.locations.list", {});
const payments = await service.capability<{
  results:{id:string;status?:string;amount_money?:{amount:number;currency:string}}[];
  cursor:string|null;errors:{category:string;code:string}[];
}>("square", "square.payments.list", {
  beginTime:"2026-11-01T00:00:00Z",endTime:"2026-11-02T00:00:00Z",limit:50,
});
render(locations, payments.results, payments.errors);
```

Time windows must be positive and no longer than 31 days, with explicit RFC3339 UTC times.
The package fixes ascending provider order and returns an opaque cursor without following it as a URL.
Pass a non-null cursor with the same operation, location, environment, window and limit until null; do not infer completion merely from a short page.
Square can be eventually consistent, and offline POS orders may appear later with server-created timestamps; an interval scan is not an immutable transaction snapshot.
Retain identifiers and reconcile subsequent updates deliberately.
Each invocation sends one upstream request without retries or automatic pagination and decodes at most 8 MiB JSON.

Output preserves source status, timestamps, IDs and money currency, omitting card/bank details, buyer contact, addresses, fulfillment recipients and raw free-form refund reasons.
The upstream provider response may contain those fields before local bounded projection; this is not a request-level promise that Square never transmits them.
Money is a safe integer in the provider's minor unit; the package rejects amounts outside JavaScript's exact integer range and never assumes every currency has two decimals.
Order totals, payment totals and refunds are different reporting objects; reconcile IDs/states rather than adding them as independent revenue.
Documented error category/code/field values remain alongside any confirmed rows, so a partial response must not be presented as complete success.
Detailed upstream error text is excluded.
Native `service.fetch` remains available for other authorized APIs; the named package implements no charge, refund, cancel or catalog mutation.

Synthetic tests verify all five wire paths, environment/version, location context, the read-only POST body, compact projection, cursor, safe money and partial errors.
No Square account, access token, paid read, sandbox credential or payment mutation was used.
Actual seller permissions, response completeness and live eventual consistency remain unverified.
