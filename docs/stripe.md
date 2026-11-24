# Stripe reporting for Data Apps

The Stripe package supplies eighteen read-only named operations with explicit reporting schemas.
Every request uses `https://api.stripe.com`, a fixed `/v1` resource endpoint, GET and the pinned `Stripe-Version: 2026-11-18.endive` header.
No named operation creates payments, issues refunds, changes subscriptions or triggers payouts.

## Connect a restricted read-only key

Create an account-scoped [restricted API key](https://docs.stripe.com/keys/restricted-api-keys) in the Stripe Dashboard.
Select **Read** only for resources the intended reports require, leave unrelated resources at **None**, and select no write permissions.
Start with an isolated sandbox and its test key when validating an installation.
Stripe recommends restricted keys instead of unrestricted secret keys for new integrations.
Follow Stripe's [key protection and access policy guidance](https://docs.stripe.com/keys) for rotation and service-host access controls.

Create a definition from the `stripe` template, choose its audience, and connect the restricted key through TDAS's write-only credential flow.
The template defaults to shared ownership, and operators can choose personal ownership when viewers should connect separate keys.
TDAS seals the key and injects the bearer header; the Data App never receives it.
Stripe explicitly supports [bearer authentication](https://docs.stripe.com/api/authentication) for restricted and secret API keys.
The static definition's `scopes` do not acquire or modify Stripe key permissions.

An operator can set the binding option `{ stripeAccount: "acct_example" }` for an explicitly authorized Connect account, following Stripe's [connected-account authentication contract](https://docs.stripe.com/connect/authentication).
Without this option, the key's account is used.
Callers cannot change the account, supply headers, override the API version or request arbitrary expansions.
Different account reporting should use separate explicitly configured definitions or bindings.
The package does not support organization keys or caller-selected `Stripe-Context`; use an account-scoped restricted key for these operations.
Stripe's [organization-key guide](https://docs.stripe.com/keys/organization-api-keys) describes the separate account-context protocol required by those keys.

## Operations and projections

Each resource below supports `.list` and `.get` after the `stripe.` prefix.
The `.get` input is `{ id }` with the resource's native object-ID prefix, except that products also support Stripe's documented merchant-supplied IDs.

| Resource | Reporting fields |
| --- | --- |
| `customers` | Customer ID, name, email, creation, mode, currency, balance and delinquency or deletion state. |
| `invoices` | Invoice and customer identities, invoice number, status, currency, subtotal, total, paid/due/remaining amounts, billing reason and timestamps. |
| `subscriptions` | Subscription and customer identities, status, currency, cancellation/trial timing, latest invoice identity and bounded embedded item/price observations. |
| `charges` | Charge, customer, PaymentIntent and balance-transaction identities, native amounts, currency, paid/captured/refunded/disputed state and failure code. |
| `payment-intents` | PaymentIntent, customer and latest-charge identities, native amounts, currency, status and cancellation/capture/confirmation state. |
| `balance-transactions` | Transaction/source identities, gross amount, fee, net, currency, category, availability, exchange rate and projected fee details. |
| `payouts` | Payout identity, amount, currency, arrival/status/method and balance-transaction identities. |
| `products` | Product identity, name, active/shippable state, default price identity and creation/update times. |
| `prices` | Price/product identities, currency, amount or decimal amount, billing scheme, recurring interval and active/type/lookup-key state. |

Reporting outputs are allowlists, not provider passthroughs.
Unknown fields are removed at every projected object boundary, including expanded identity references and nested subscription prices.
The package never returns provider `client_secret`, invoice confirmation secrets, hosted invoice URLs, invoice PDFs, payment-action URLs, receipt URLs or receipt emails.
It also omits arbitrary metadata, payment method details, bank-account details and unselected nested provider objects.
An expanded reference is reduced to its ID rather than exposing the expanded object.
Use the discoverable output schema for the exact supported fields.

## Bounded reads and cursors

```ts
const page = await service.capability("stripe", "stripe.invoices.list", {
  customer: "cus_example",
  status: "paid",
  created: { gte: 1793491200, lt: 1796083200 },
  limit: 100,
});
```

List operations return `{ object: "list", data, has_more }` with projected rows and no provider URL.
The app explicitly requests each [cursor page](https://docs.stripe.com/api/pagination).
Use the last row's ID as `starting_after` to move forward, or the first row's ID as `ending_before` to move backward.
Those cursor inputs are mutually exclusive and must be IDs for the selected resource, including custom product IDs; they are never URLs or authorization material.
`limit` is an integer from 1-100, and omission retains Stripe's default.
No automatic pagination, search partitioning or account traversal occurs.
Live writes can change page membership, so a page sequence is not a snapshot.

Typed filters include creation timestamps/ranges, customer relationships where supported, invoice/subscription/payout states, price/product activity, recurring prices and price lookup keys.
Query arrays and timestamp ranges use Stripe's documented bracket encoding.
No arbitrary query keys or expansion paths are accepted.
Stripe's default subscription list excludes canceled subscriptions, and the default price list returns active prices; explicitly choose `status: "all"` or `active: false` when that is the intended report.
Embedded subscription items retain their own `has_more` field; the package does not claim that the embedded page contains every item.

## Amounts and accounting meaning

Integer monetary fields retain their native Stripe minor-unit values and explicit currency.
The adapter never divides amounts by one hundred or converts currencies.
Zero-decimal currencies and Stripe's [special currency rules](https://docs.stripe.com/currencies) require appropriate display logic in the app.
`unit_amount_decimal` remains a string in native decimal minor units, preserving its precision.
A customer's nullable currency remains unknown instead of being assigned an invented currency.
Keep presentment and settlement amounts separate, group totals by currency, and distinguish invoice obligations from collected charges and payout cash movement.
The adapter does not define revenue recognition or guarantee that independently fetched resources reconcile to a consistent snapshot.

## Versions, failures and verification

The pinned version follows Stripe's [current stable API version](https://docs.stripe.com/api/versioning), verified when this package was implemented.
Stripe publishes monthly compatible updates within a release family and can introduce breaking changes in a new major release family.
Upgrading the package's pinned header requires an intentional compatibility review.

Stripe [rate and concurrency limits](https://docs.stripe.com/rate-limits) vary by account, mode and endpoint.
Known `Stripe-Rate-Limited-Reason` values on HTTP 429 produce `stripe-rate-limited` with a sanitized reason and an integer `retryAfterSeconds` when supplied.
An unclassified or headerless 429 becomes `stripe-busy`, because Stripe documents that it can represent a lock timeout rather than a rate limit.
No request is automatically retried.
HTTP errors become `stripe-http-error`, while malformed, unexpected or oversized results become `stripe-invalid-response` or `stripe-response-too-large`.
Provider error bodies are not reflected in diagnostics, and named JSON responses are capped at 8 MiB.

Endpoint contracts were checked against the official list references for [customers](https://docs.stripe.com/api/customers/list), [invoices](https://docs.stripe.com/api/invoices/list), [subscriptions](https://docs.stripe.com/api/subscriptions/list), [charges](https://docs.stripe.com/api/charges/list), [PaymentIntents](https://docs.stripe.com/api/payment_intents/list), [balance transactions](https://docs.stripe.com/api/balance_transactions/list), [payouts](https://docs.stripe.com/api/payouts/list), [products](https://docs.stripe.com/api/products/list), and [prices](https://docs.stripe.com/api/prices/list).
Focused synthetic tests exercise every named list/get path, read-only methods, version/account headers, strict cursors and inputs, query encoding, minor-unit preservation, nested output projection, secret/URL removal and throttling failures without retries.
No Stripe account, credential, authenticated request or live payment action was used for verification.
