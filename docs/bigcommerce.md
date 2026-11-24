# BigCommerce commerce reporting

`bigcommerceProvider` provides three GET-only reporting operations for one BigCommerce store, using the `bigcommerce` template and sealed static `X-Auth-Token` placement.
Replace the reserved `.invalid` API base before saving with exactly `https://api.bigcommerce.com/stores/STORE_HASH`, using the actual store hash supplied by the merchant's API account.
Set each binding's `apiBase` to that same exact value and configure `catalogCurrency` as the store's actual catalog/base currency.
The native allowlist enforces the saved store path; a binding cannot redirect the credential to another store or host.
Use a store-level API account with Products read-only `store_v2_products_read_only` and Orders read-only `store_v2_orders_read_only`, restricted to only the reporting functions required.
The [official API-account guide](https://docs.bigcommerce.com/developer/docs/overview/api-fundamentals/api-accounts) documents these scopes and the management API host.
The preset uses an already-issued token, not an invented OAuth installation or renewal flow, and does not require the API account's client secret in Data App code.
Store tokens must be replaced/revoked through the merchant's account policy when needed.
Shared ownership deliberately shares that account's store authority with authorized app viewers; choose personal ownership when each viewer needs a separate connection.

| Operation | Read behavior |
| --- | --- |
| `bigcommerce.orders.list` | V2 orders, compact monetary/status summary, explicit created-date interval under 366 elapsed days |
| `bigcommerce.products.list` | V3 catalog, fixed price/stock projection and actual pagination metadata |
| `bigcommerce.refunds.list` | V3 order-filtered refund IDs, timestamps and payment processing signals |

```ts
const orders = await service.capability("bigcommerce", "bigcommerce.orders.list", {
  createdAfter: "2025-01-01T00:00:00Z", createdBefore: "2025-01-31T23:59:59Z",
  page: 1, limit: 25,
});
const catalog = await service.capability("bigcommerce", "bigcommerce.products.list", {
  page: 1, limit: 25,
});
const refunds = await service.capability("bigcommerce", "bigcommerce.refunds.list", {
  orderId: 100, page: 1, limit: 25,
});
```

The [official Orders V2 contract](https://github.com/bigcommerce/api-specs/blob/main/reference/orders.v2.oas2.yml) defines the RFC3339 created-date filters and `id:asc` sort used here.
`statusId` optionally narrows orders by the store's numeric status ID; retain both returned status ID and label rather than assuming a universal custom-status meaning.
Orders return totals including/excluding tax, tax, refunded amount, counts where available, and monetary currency/exchange context.
All order amounts and exchange rates remain their documented decimal strings.
The display `currency_code`, transactional `default_currency_code` and optional `store_default_currency_code` are distinct.
Do not combine stores/currencies or apply exchange rates twice; interpret the original currency fields according to the merchant's multi-currency setup.
This provider does not invent normalized revenue, net-sales or settlement amounts.
Refunded amount, tax, discounts, shipping, store credit and payment settlement are different concepts, so a business revenue measure requires an explicit policy.
Orders V2 does not provide the V3 field projection used by the catalog endpoint; the upstream order body can contain addresses, but the named output schema strips billing/shipping addresses, contacts, customer messages, resource links and other unselected data.
Do not treat native order fetch as having the same projection.

The [official Catalog Products contract](https://github.com/bigcommerce/api-specs/blob/main/reference/catalog/products_catalog.v3.yml) supports `include_fields` and pagination.
Catalog amounts remain API numbers, with JavaScript precision limits, rather than manufactured exact strings.
`catalogCurrency` is explicitly operator-declared context, not a currency independently discovered in each product response.
Do not combine catalog prices with orders before verifying store currency and tax configuration.
Inventory quantities are the catalog's default-location values, not a full multi-location stock ledger.
`inventory_tracking` distinguishes product, variant and untracked stock; a zero or untracked product quantity must not automatically be reported as sold out.
This package does not fan out to variants, inventory locations or availability reservations.

The [Orders V3 contract](https://github.com/bigcommerce/api-specs/blob/main/reference/orders.v3.yml) documents refund collection GET `/orders/payment_actions/refunds` and the `order_id:in` filter.
The operation requires every returned refund to match the requested order ID.
It retains payment provider labels and offline/declined signals, excluding free-text reasons/decline messages and payment amounts without separate currency context.
A refund record or non-declined flag does not independently prove final bank settlement; offline refunds and asynchronous payment processing need business reconciliation.
The operation never calls refund quote/create or payment-action mutations.

All pages are explicit, with page 1-1,000 and limit 1-100.
Products retain factual `pagination` and expose `nextPage`.
Orders V2 and the refund collection lack an authoritative exact total in these response contracts; a full page sets `hasMorePossible:true`, and `nextPage` proposes another read that can legitimately return empty.
A short page is the ordinary exhaustion signal.
`pageLimitReached:true` distinguishes the local 1,000-page ceiling from exhaustion.
Keep filters, limit and binding fixed while paging, and reconcile by order/product/refund ID because numbered pages are not snapshots.
No returned pagination link is followed.
One invocation performs one request, no automatic retry, with an 8 MiB decoded JSON limit; malformed pages, HTTP errors and throttling fail explicitly.
Native `service.fetch("bigcommerce", "/v3/catalog/products?limit=25&page=1")` uses the saved store base, but requires independent selection/bounds and exposes the vendor response directly.
No live store, merchant token, order write, refund action or billed/private request was used in validation.
Three fixture tests cover discovery/templates, native wire paths/filters, currency/decimal preservation, stripped personal/free-text fields, real pagination shapes, refund identity and error/date bounds.
