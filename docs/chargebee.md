# Chargebee billing reporting

The `chargebeeProvider` package reads one exact Chargebee site's customer identifiers, subscriptions, invoices and credit-note summaries.
The `chargebee` template contains the reserved `https://tenant.invalid/api/v2` placeholder.
Before saving, replace it with the operator's actual `https://{site}.chargebee.com/api/v2`, then use that identical value as binding apiBase.
This named package supports that documented site host format; regional/custom API hosts need a separately verified integration rather than a wildcard.
The router's exact allowlist is authoritative and no provider-returned host or URL is followed.
Test and live sites have separate credentials and data; use the matching site's key and host.

The [official authentication guide](https://apidocs.chargebee.com/docs/api/auth) requires Basic authentication with API key as username and an empty password.
The template uses the service's explicit basic-api-key placement: connect a sealed raw token, and the router constructs `Basic base64(key + ":")`.
Do not pre-encode the key, use a site login password, or put a secret in apiBase/options/request inputs.
Use a [read-only key](https://www.chargebee.com/docs/billing/2.0/site-configuration/api_keys) with the required transactional/configuration visibility rather than a publishable or full-access key.
A key's site/business-entity permissions determine actual visibility; this package does not elevate them or claim every site resource is visible.
Shared ownership shares the operator's key across its audience; separately configured personal ownership uses a viewer-supplied key.
No OAuth scope, sign-up or key-management operation is included.

| Operation | GET path | Selected reporting data |
| --- | --- | --- |
| `chargebee.customers.list` | `/customers` | Stable ID, collection preference, currency preference and resource timestamps/version |
| `chargebee.subscriptions.list` | `/subscriptions` | Customer ID, state/term and plan or subscription-item amounts |
| `chargebee.invoices.list` | `/invoices` | Customer/subscription IDs, state/currency, totals, paid/due/credit/write-off amounts |
| `chargebee.credit-notes.list` | `/credit_notes` | Referenced invoice/customer, type/state/currency and credit allocations/refunds |

The [customer](https://apidocs.chargebee.com/docs/api/customers/list-customers), [subscription](https://apidocs.chargebee.com/docs/api/subscriptions/list-subscriptions), [invoice](https://apidocs.chargebee.com/docs/api/invoices/list-invoices) and [credit-note](https://apidocs.chargebee.com/docs/api/credit_notes/list-credit-notes) references are the endpoint authorities.
Responses can include related customer/card/addresses before local projection; named output omits contacts, billing/shipping addresses, cards, payment-source data and free-form extensions.
Subscription output retains either legacy plan fields or current Product Catalog subscription_items where supplied and does not infer a catalog model from missing fields.
No customer, subscription, payment, credit-note or invoice mutation is implemented.

```ts
const page = await service.capability<{
  results:{id:string;customer_id:string;status:string;currency_code:string;total?:number}[];
  nextOffset:string|null;
}>("chargebee", "chargebee.invoices.list", {limit:20});
render(page.results);
if (page.nextOffset !== null) {
  const next = await service.capability("chargebee", "chargebee.invoices.list", {
    limit:20,offset:page.nextOffset,
  });
  render(next);
}
```

The [list contract](https://apidocs.chargebee.com/docs/api/list-ops) uses an opaque next_offset, not a numeric row offset.
Pass it back unchanged as offset with the same site, operation, key authority and limit, stopping when nextOffset=null.
Do not increment/decode the token, move it between list types or follow it as a URL.
Each page is capped at 100 records and 8 MiB decoded JSON, with one GET and no automatic retry/page walk.
List endpoints are eventually consistent and a paged scan is not an immutable billing snapshot.
Record extraction time and resource_version/updated_at for reconciliation; use native documented filters for an incremental workflow with an explicit overlap strategy.

Integer money fields remain exact safe minor-unit integers; multi-decimal quantity/unit-price/amount fields remain provider decimal strings.
Amounts outside the JavaScript exact-integer range are rejected instead of rounded silently.
Do not assume two decimal places or sum currencies together; retain currency_code and the field's product-specific definition.
Invoice totals, credits, refunds, due amounts and paid amounts have distinct accounting meanings and cannot be added indiscriminately.
Resource timestamps are provider epoch seconds, while resource_version has its own provider change/version meaning.
No rendered invoice/PDF URL is exposed or fetched.
HTTP 429 and API failures remain errors, without retries or any claim that a financial read is free of service/account charges.

Fixture tests verify all four native paths, current sealed Basic key-colon placement, exact host replacement, cursor encoding, projection, integer/decimal precision, malformed output and rate limits.
No Chargebee key, test/live account, private billing read or remote action was used.
Actual tenant entitlement, catalog configuration, business-entity access and live pagination remain unverified.
