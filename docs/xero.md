# Xero accounting reports

`xeroProvider` exports ten opt-in reads from `src/extensions/xero/operations.ts`.
Catalog template `xero` configures a confidential Xero Web app, authorization code consent and form-encoded HTTP Basic client authentication at `https://identity.xero.com/connect/token`.
Register the exact service HTTPS callback URL with Xero and supply the app client ID and sealed client secret.
The authorization endpoint is `https://login.xero.com/identity/connect/authorize`; the preset does not mix a public PKCE app's acquisition protocol with a confidential Web app's credentials.
Access tokens expire after approximately 30 minutes and the response's `expires_in` is mapped rather than hard-coded.
The template requests `offline_access` and requires replacement refresh tokens; Xero refresh tokens last up to 60 days and rotate on use.
TDAS serializes connection refresh and stores replacements.
Xero documents a 30-minute grace period for a lost refresh response; TDAS does not invent a safe automatic replay, and an uncertain lost replacement can still require reauthorization.
Remote refresh-token revocation requires client authentication and is not configured by this data-only preset.

The preset requests only `accounting.reports.balancesheet.read` and `accounting.reports.profitandloss.read` in addition to offline access.
These are the current granular report scopes; the broad `accounting.reports.read` scope is deprecated and is not a new default.
Additional installed reads require explicit corresponding scopes and renewed consent as shown below.
Selecting an operation does not add scopes, and a valid token does not bypass the user's Reports permission or organization role.
The connecting user must have the applicable Standard/Adviser/Administrator role and Connected Apps permission, with Reports access for reporting endpoints.
Scopes are additive at Xero, so reducing an existing consent requires revocation and fresh consent rather than merely editing a definition.

| Names after `xero.` | Required read scope |
| --- | --- |
| `connections.list` | Existing consent; lists organizations connected to this app identity |
| `reports.balance-sheet` | `accounting.reports.balancesheet.read` |
| `reports.profit-and-loss` | `accounting.reports.profitandloss.read` |
| `reports.trial-balance` | `accounting.reports.trialbalance.read` |
| `reports.bank-summary` | `accounting.reports.banksummary.read` |
| `organisation.get`, `accounts.list`, `tracking-categories.list` | `accounting.settings.read` |
| `invoices.list`, `invoices.get` | `accounting.invoices.read` |

Tenant discovery and reporting scope are separate.
`connections.list` calls the non-tenanted `GET /connections`, returning allowed tenant IDs/names/types without picking one.
Use it during setup to identify the intended organization, then bind its exact UUID as the installed accounting operation's required `tenantId` option.
Every accounting request sends that operator-bound value as `Xero-Tenant-Id`, and its result repeats that tenant identity.
A viewer's input cannot override the tenant, even if the underlying connected identity can access multiple customers.
Personal definitions can bind their intended tenant in the same way.
A connection ID used for connection lifecycle is different from the tenant ID used for accounting calls.
Xero remains authoritative for the token's current tenant consent; the package never selects the first tenant, grants another tenant or silently follows a changed organization.
All requests use fixed `https://api.xero.com`, JSON acceptance, and named `/api.xro/2.0` accounting routes.

Financial reports require explicit dates instead of silently depending on the current month.
Balance Sheet and Trial Balance take `date`; Profit and Loss and Bank Summary take ordered `fromDate`/`toDate`.
The comparison range is conservatively limited to the report guide's 1-11 prior periods, with MONTH/QUARTER/YEAR timeframes where supported.
Xero's OpenAPI describes up to 12 for P&L while its report guide says 11, so this package uses their common supported range.
`paymentsOnly` selects the provider's cash basis when true; omission leaves the provider default.
`standardLayout` and tracking category/option inputs map to their report-specific documented arguments, not generic filters.
Comparative P&L periods reuse the requested day range and can truncate prior months when starting from a shorter month; use the provider's returned report titles/date columns to interpret periods.
Balance Sheet follows Xero's month-end report semantics rather than inventing a daily ledger balance.

Reports preserve the provider's ordered titles, headers, sections, nested rows, summary rows, cells and account attributes.
Cell `Value` strings, including decimal formatting, negative values and blanks, are preserved rather than parsed as floats or flattened into guessed metrics.
Amounts and dates are report data, not conversion instructions; no exchange-rate conversion, aggregation, financial advice or currency inference is performed.
Use `organisation.get` with separately consented settings read scope when base-currency/timezone/fiscal-year context is needed.
Report cell formatting and .NET-style date strings remain native.
These report endpoints do not expose a pagination protocol, and the package does not pretend a large truncated response is complete.
JSON responses above 8 MiB fail with an explicit response-size error rather than returning a partial report.

Invoice reads are summary projections for receivables/payables reporting, with currency/rate, native monetary amounts, invoice/contact identity, status, dates and outstanding/paid totals.
They omit line items, payment/bank details, online invoice URLs, attachments, contact addresses and arbitrary fields.
Native numeric invoice amounts are currency amounts, not invented minor-unit integers; do not add different currencies without an explicit conversion policy.
`invoices.list` always sends a page and bounded 1-1000 page size (default 100), `summaryOnly=true` and stable UpdatedDateUTC ascending ordering.
IDs, contact IDs and status lists use documented comma-separated query arguments.
Native `pagination` counters are retained when supplied; callers explicitly advance pages and do not infer a snapshot or total from row count.
`modifiedSince` becomes the documented UTC date-time `If-Modified-Since` header for accounts and invoice lists.
An incremental filter is not a deletion feed, atomic snapshot or guarantee against page movement.
Account/organization projections omit bank numbers, tax identifiers, addresses and legacy API key properties.
Tracking categories/options preserve identities needed to construct report filters.

Each result reports `success` or `partial`, the fixed tenant where applicable, and projected `data`.
Top-level provider warnings become a warning count with raw details omitted; invoice `HasErrors` remains visible and marks the result partial.
Do not treat a partial invoice envelope as complete successful financial coverage.
Malformed envelopes or non-OK declared statuses fail as `xero-invalid-response`.
HTTP permission/not-found/validation failures preserve the upstream status through `xero-http-error`, with no raw diagnostic body text.
A 429 becomes `xero-rate-limited` and preserves a validated `Retry-After` seconds hint.
Current documented limits include five concurrent calls and 60 calls/minute per tenant, tier-dependent daily limits, and an application-wide minute quota; the package does not schedule or retry around them.
No invoices, journals, accounts, payments, report layouts, scopes or consent settings are mutated.
Custom Connections, Payroll, Finance and the beta Account Data API have separate protocols/entitlements and are not installed here.

Verification used eight synthetic tests for template/descriptor installation, actual shared OAuth/refresh request encoding and replacement mapping, two-tenant discovery versus bound report scope, report hierarchy/decimal cells, tracking/date queries, invoice paging/warnings, declared settings status validation and permission/rate/error paths.
No Xero credentials, live tenant or financial write was used.
Sources: [official Accounting OpenAPI](https://github.com/XeroAPI/Xero-OpenAPI/blob/cad38324682120cf646043331583cd1e146e7d63/xero_accounting.yaml), [Identity OpenAPI](https://github.com/XeroAPI/Xero-OpenAPI/blob/cad38324682120cf646043331583cd1e146e7d63/xero-identity.yaml), [granular scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/), [Web OAuth](https://developer.xero.com/documentation/guides/oauth2/auth-flow/), [token lifecycle](https://developer.xero.com/documentation/guides/oauth2/token-types/), [official SDK Basic refresh encoding](https://github.com/XeroAPI/xero-node/blob/master/src/XeroClient.ts), [report semantics and parameters](https://developer.xero.com/documentation/api/accounting/reports), [invoice paging](https://developer.xero.com/documentation/api/accounting/invoices), [permissions](https://developer.xero.com/faq/permissions), and [rate limits](https://developer.xero.com/documentation/best-practices/api-call-efficiencies/rate-limits).
