# Recurly subscription and invoice reporting

The `recurlyProvider` package reads compact subscription and invoice metadata from a site-scoped Recurly API key.
Use `recurly` with region us and exact `https://v3.recurly.com`, or `recurly-eu` with region eu and exact `https://v3.eu.recurly.com`.
The site is selected by the private key's authority, not a caller-supplied tenant hostname.
US and EU data/keys must use their correct regional endpoint; the router's exact allowlist prevents accidental cross-region routing.
Use the appropriate site's sandbox/test account for development rather than assuming an environment flag isolates production data.
No private account was contacted during this implementation.

The [published Recurly OpenAPI](https://recurly.com/developers/api/spec/v2021-02-25.yaml) confirms both v3 origins and Basic authentication with key as username and empty password.
The templates use basic-api-key placement with a sealed raw token; the router builds Basic base64(key + ":") without requiring pre-encoding or a login password.
The [key guide](https://docs.recurly.com/recurly-subscriptions/docs/api-keys) states private keys grant full account access.
These named operations are read-only, but neither the key nor the native connection is narrowed to read-only by this package.
Give the definition's audience access only when that broader authority is appropriate.
No OAuth scope, least-privilege key subtype or automatic site lookup is invented.
Shared ownership uses the operator's site key; a separate personal definition can hold a viewer-supplied key with that site's authority.

| Operation | GET path | Projection |
| --- | --- | --- |
| `recurly.subscriptions.list` | `/subscriptions` | Identity/state/currency, account ID, periods, quantity and totals |
| `recurly.invoices.list` | `/invoices` | Identity/state/type/currency, account ID, subtotal/total/paid/balance/tax/discount and dates |

Every request sets `Accept: application/vnd.recurly.v2021-02-25+json`, the currently documented latest GA v3 API version in the [version index](https://recurly.com/developers/api/).
It is a required version header, not a date URL prefix or a claim that v3 was last changed in 2021.
The published OpenAPI is the route/host authority where examples on other help pages use a different hostname.
Raw customer names, emails, account codes, billing/payment details, invoice-hosted URLs and other extensions are excluded from named output.
The upstream response can contain those fields before local bounded projection; the package does not claim server-side field selection.
No subscription, invoice, payment or account mutation is included.

```ts
const page = await service.capability<{
  data:{id:string;state:string;currency:string;total?:number}[];
  has_more:boolean;nextPage:string|null;
}>("recurly", "recurly.invoices.list", {
  beginTime:"2026-11-01T00:00:00Z",endTime:"2026-11-02T00:00:00Z",limit:20,
});
render(page.data);
if (page.nextPage !== null) {
  const next = await service.capability("recurly", "recurly.invoices.list", {
    beginTime:"2026-11-01T00:00:00Z",endTime:"2026-11-02T00:00:00Z",limit:20,
    nextPage:page.nextPage,
  });
  render(next);
}
```

The named window is positive and at most 31 days, with limit 1-200.
Requests fix sort=updated_at and order=asc as recommended by the OpenAPI to reduce records moving behind a descending cursor.
begin_time/end_time inclusively filter that selected update field, not an invoice's service or issue date.
For adjacent extraction windows overlap boundary timestamps and reconcile IDs/updated_at rather than assuming disjoint inclusive endpoints.
This is not an immutable snapshot; a changing record may move during a scan.

Recurly's official list envelope returns has_more and a next URL.
The package accepts one opaque cursor on the configured regional origin and exact resource path.
It rebuilds the next request with the report's original limit, sort, order and time window, including when the provider supplies only a cursor.
Conflicting fields, extra fields, credentials, fragments and repeated continuations fail explicitly.
The returned relative nextPage includes the report bounds so the next call can verify them.
Do not synthesize/decode the cursor or move it between accounts.
Stop on has_more=false/nextPage=null; no next page or retry happens automatically.
Every response is bounded at 200 rows and 8 MiB decoded JSON.

Recurly v3 amount fields are native decimal JSON numbers rather than the integer minor-unit convention of Square/Chargebee.
The package retains them as supplied and does not multiply/divide them or claim arbitrary decimal precision beyond the JSON/JavaScript number representation.
Retain currency and use a reviewed accounting export or suitable decimal pipeline when exact ledger arithmetic is required.
Subscription totals and invoice balances have different semantics; do not treat every state as recognized revenue or every obligation as a payment.
HTTP, invalid-version, malformed and rate-limit errors remain errors; no call is automatically retried.

Fixtures verify both resource routes, regional hosts, version header, sealed Basic key-colon placement, compact projections, decimal money, valid continuation and hostile/mutated link rejection.
No Recurly key, financial-account connection, private read or paid service action was used.
Actual site settings, response completeness and live continuation remain unverified.
