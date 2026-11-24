# WooCommerce commerce reporting

`woocommerceProvider` provides GET-only order, product and variation reporting from the current WordPress REST integration `/wp-json/wc/v3`.
This is the merchant's WooCommerce management REST API, distinct from WooCommerce.com's account API, the Store API and the obsolete `/wc-api/v3` interface.
Use the `woocommerce` template and replace its reserved `.invalid` URL with the exact HTTPS site base, including a WordPress installation subdirectory if applicable, ending in `/wp-json/wc/v3`.
Binding options are `{apiBase, catalogCurrency}`, with the same saved site base and the merchant's actual catalog currency.
The native exact-host/base-path allowlist enforces that selected site; named options cannot route credentials to another site.
Standard pretty permalinks and a working HTTPS WordPress REST route are prerequisites; the package does not use a `rest_route` query-string alternate.

The [official authentication guide](https://developer.woocommerce.com/docs/apis/rest-api/authentication/) permits HTTPS Basic authentication with Consumer Key as username and Consumer Secret as password.
Create a Read-only REST API key for an appropriately restricted WordPress user, then seal that pair using the service's static Basic credential interface.
Never put either value in URL query parameters, Data App source, binding options or inputs.
The selected WordPress user's roles/capabilities and key permissions determine authority, and deleting that user invalidates the key.
This preset does not initiate an application-authentication callback, emulate OAuth 1.0a, or renew a revoked key.
If a reverse proxy drops Authorization, repair the approved HTTPS deployment rather than falling back to credentials in the query string.
Shared ownership shares that selected user's read authority with authorized app viewers; use personal ownership for separate viewer credentials.
There are no OAuth scope strings for this preissued Read-key preset.

| Operation | Result |
| --- | --- |
| `woocommerce.orders.list` | Compact totals, currency, dates, status and signed refund summaries within an explicit under-366-day created interval |
| `woocommerce.products.list` | Fixed catalog price/tax/stock projection |
| `woocommerce.variations.list` | One product's variation price/tax/stock projection, preserving parent-managed stock |

```ts
const orders = await service.capability("woocommerce", "woocommerce.orders.list", {
  after: "2025-01-01T00:00:00Z", before: "2025-01-31T23:59:59Z",
  page: 1, perPage: 25, status: "any",
});
const products = await service.capability("woocommerce", "woocommerce.products.list", {
  page: 1, perPage: 25,
});
const variations = await service.capability("woocommerce", "woocommerce.variations.list", {
  productId: 100, page: 1, perPage: 25,
});
```

The [current orders reference](https://developer.woocommerce.com/docs/apis/rest-api/v3/orders/) defines the time filters, decimal strings, currencies and refund summaries.
Order reads send `dates_are_gmt=true`, sort ascending by ID, and use the explicit after/before timestamps without substituting site-local date output.
After/before are the vendor's published-date boundaries, not a claim of inclusive SQL-style bounds; reconcile exact window-edge records deliberately when partitioning history.
Output keeps the returned GMT timestamps, which may omit a literal `Z` suffix, and does not relabel local timestamps as GMT.
Money remains decimal strings, including signed refund totals, instead of binary floating-point conversions.
The order's actual `currency` travels with total, tax, discount and shipping totals.
The API's default order decimal rendering applies; this package does not override `dp` or promise storage-level arbitrary precision.
Refund summaries indicate refund records and amounts, not proof of a successful external gateway settlement.
Do not subtract tax or refund totals twice or equate order total with cash collected; define revenue/settlement policy separately.
A partial refund need not produce an order-level `refunded` status.
This package does not request refund creation or other order actions.

The [product reference](https://developer.woocommerce.com/docs/apis/rest-api/v3/products/) and [variation reference](https://developer.woocommerce.com/docs/apis/rest-api/v3/product-variations/) define stock and string-price fields.
An empty price string remains empty, and null stock quantity is not converted to zero.
`catalogCurrency` is operator-declared store context; product responses do not independently verify it.
Prices must be interpreted with the merchant's currency/tax settings and the retained tax status/class, not assumed to be tax-inclusive customer quotes.
`manage_stock`, `stock_status` and quantity are separate signals; variation stock can be parent-managed.
A parent product listing is not an automatically expanded variant inventory table.
Plugin-generated price, stock or custom order-status behavior can differ; unsupported response shapes fail rather than silently guessing.

All reads send a fixed `_fields` projection and validate a second output projection.
Billing/shipping addresses, customer IDs/notes, emails, order keys, payment tokens, links, free-text metadata and refund reasons are excluded from named output.
No response URL is followed.
Page is 1-1,000 and perPage is 1-100; totals/totalPages are read from unique numeric `X-WP-Total` and `X-WP-TotalPages` headers.
A proxy removing those headers makes the operation fail explicitly instead of fabricating completeness.
Keep date/status filters, perPage and binding fixed while using `pagination.nextPage`.
`pageLimitReached:true` indicates the local ceiling while upstream still reports more pages.
Numbered pages are not snapshots: concurrent changes can shift results, so reconcile by IDs and modification times.
Each invocation makes one request with no automatic retry and an 8 MiB decoded JSON bound.
HTTP errors/rate limits, malformed bodies and invalid/missing pagination fail explicitly without returning partial success.
Native `service.fetch("woocommerce", "/products?per_page=25&page=1")` is available on the saved site, with independent projection/pagination responsibility and the same key authority.
No live merchant site, consumer key/secret, private order data or external write was used.
Three fixture tests cover discovery/Basic template, wire projection/time flags, signed monetary strings, stock/variation semantics, header paging and error/date/site-base boundaries.
