# QuickBooks Online accounting reports

`quickBooksOnlineProvider` exports ten read operations from `src/extensions/quickbooks-online/operations.ts`, with package ID `quickbooks-online`.
Templates `quickbooks-online` and `quickbooks-online-sandbox` configure separate production and sandbox OAuth definitions.
Create an Intuit QuickBooks Online Accounting app, register the service's exact HTTPS callback URL, and configure the matching Production or Development client ID and sealed client secret.
The preset uses authorization code consent at `https://appcenter.intuit.com/connect/oauth2` and form-encoded HTTP Basic exchange/refresh at `https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer`.
Only `com.intuit.quickbooks.accounting` is requested; Payments, OpenID profile, Payroll and other product scopes are not added.
The accounting scope grants Accounting API access and is not a read-only scope, even though every named operation here is a GET read.
Named reads do not reduce the underlying connected credential's authority or override the installation's native API grants.

Access-token expiry is mapped from `expires_in`, ordinarily one hour.
The template requires the refresh token and saves the latest returned token pair rather than assuming an older refresh value stays current.
Refresh access rolls with use for up to 100 days of inactivity, and Intuit introduced a five-year maximum refresh lifetime in June 2026.
TDAS serializes refresh and handles a rejected/expired grant by requiring reconnect rather than retrying a refresh in a loop.
The optional Intuit refresh-hard-expiry response feature is not requested because the shared token protocol does not send its custom opt-in header or model refresh-token deadlines.
This preset does not claim to proactively track that separate five-year deadline.
A lost refresh outcome can require reauthorization; no business request is replayed automatically.
Remote token revocation requires client authentication and is outside this data-only preset's configured lifecycle.

Every installed operation requires operator options `{ realmId, environment }`, where environment is `production` or `sandbox` (default production).
The realm ID is the exact decimal company identifier and stays a string so a long value is not rounded.
Get it from the authorized Intuit company setup context; the OAuth callback also identifies it as `realmId`.
TDAS does not copy that callback field into operation options, discover all companies from a token, or pick a realm automatically.
Bind the intended company alongside its matching connection and verify with `company.get` before exposing a shared reporting binding.
`CompanyInfo.Id` is an entity identifier and must not be guessed to be the OAuth realm ID.
A viewer's input cannot override the realm, environment, HTTP headers or host, even when a connected identity can administer other companies.
Intuit ties Accounting tokens to the company authorized in consent; an unrelated realm or wrong sandbox/production credential is not automatically authorized.
Reconnecting to another company requires deliberate operator reconciliation of the binding.

The only API origins are `https://quickbooks.api.intuit.com` and `https://sandbox-quickbooks.api.intuit.com`, selected by the operator's fixed enum.
Each template authorizes only its corresponding origin; the upstream router enforces that host selection.
Discovery checks authentication compatibility and does not validate that an operation's environment option matches the definition.
All routes are fixed under `/v3/company/{realmId}`, request JSON explicitly and send `minorversion=75`.
Version 75 is the current documented baseline; Intuit retired versions 1-74 beginning August 2025, so this package does not pretend an older minor version is available.
There are no write, batch, payment-processing, PDF, send-email, attachment or command operations.

| Names after `quickbooks-online.` | Reporting data |
| --- | --- |
| `company.get` | Company identity/name, country, fiscal-year start and default timezone |
| `accounts.list` | Chart-of-accounts identity, classification, currency and native balances |
| `customers.list`, `vendors.list` | Business identity, active state, currency, balances and parent joins |
| `invoices.list`, `invoices.get` | Invoice identity/date, totals/outstanding balance and customer join |
| `bills.list`, `bills.get` | Bill identity/date, totals/outstanding balance and vendor/account joins |
| `reports.profit-and-loss` | Explicit date-range income statement with Cash/Accrual basis |
| `reports.balance-sheet` | Explicit as-of balance sheet with Cash/Accrual basis |

Every result repeats its realm/environment context.
Entity projections preserve IDs and metadata timestamps while omitting email/phone/address data, tax identifiers, bank/account numbers, lines, private notes, payment details, invoice/payment links and arbitrary returned fields.
Native numeric transaction amounts and currency/rate references remain unscaled currency amounts, not invented minor-unit values.
Do not add balances across currencies or reinterpret missing currency context as a known base currency.
The financial report Header's Currency and ReportBasis describe the returned report itself.

Reports preserve ordered native `Header`, `Columns` and nested `Rows`, including sections, header cells, detail cells, totals, IDs and metadata.
Decimal cell strings, including negative values and blanks, remain strings; the package does not flatten, aggregate, convert currencies or guess a metric from a label.
P&L requires `start_date < end_date`; Balance Sheet requires `end_date`, and both require explicit `accounting_method: Cash | Accrual`.
The named P&L subset permits Total/Month/Quarter/Year grouping, with the provider's actual returned columns remaining authoritative.
No rolling date macro silently changes the report period, and unsupported report-specific filters are not passed through.
An explicit `Header.Option` NoReportData flag is preserved and permits an empty report without fabricated zero rows or financial values.
A provider Fault is a failure, not a no-data report, even when returned with HTTP 200.
These report endpoints do not expose a page protocol; an oversized response fails rather than returning a truncated report.
Report layouts/features can differ from customized QuickBooks UI reports and depend on the company's product, country and entitlement.

Entity lists use provider query language internally but never accept caller SQL, arbitrary field names or table names.
They generate fixed SELECT statements for one named entity with typed active state, transaction dates and/or updated-since filters, followed by numeric STARTPOSITION/MAXRESULTS.
Directory lists default to active entities and can explicitly request inactive or all active states.
Offsets are one-based and maximum results are 1-1000, defaulting to 100.
All values that become query literals are validated dates/timestamps, booleans or integers; display names and free text are not interpolated into predicates.
The output separates requested maximum, native returned `maxResults` when supplied, counted returned rows and optional provider total count.
A native `maxResults` value can describe the returned record count, so it is not presented as the requested page size.
Advance the input start position deliberately and retain the original filters; no supported continuation cursor or complete-total claim is invented.
An empty QueryResponse becomes a known empty records array, while a mismatched resource or nested Fault fails instead of masquerading as empty financial data.
Intervening edits can move page membership, and updated-since reads do not provide a deletion feed, snapshot isolation or a durable accounting audit log.
No private/desktop/GraphQL API fallback is used to fill missing reporting data.

Responses are bounded to 8 MiB, validated and projected.
Permission, not-found, validation and product errors retain their upstream status through `quickbooks-online-http-error` without raw provider diagnostics.
A successful HTTP response containing a root or query Fault becomes `quickbooks-online-fault`.
HTTP 429 becomes `quickbooks-online-rate-limited` with at least the documented 60-second wait, extended by a larger valid integer Retry-After value when supplied.
Current documented REST limits include 500 requests/minute per realm and 10 requests/second per realm/app; application partner-tier monthly quotas can also throttle calls.
The package performs no automatic retry, page walking, dispatch or financial write.

Eight synthetic tests verify templates, fixed realm/environment, actual shared OAuth/refresh wire encoding and replacement mapping, report hierarchy/no-data handling, minor version, generated query predicates/paging, entity privacy projections and fault/permission/throttle behavior.
No credentials, paid API call, sandbox company, production financial data or remote write was used.
Sources: [OAuth and current refresh lifecycle](https://static.developer.intuit.com/output_html/qbo/docs/develop/authentication-and-authorization/oauth-2.0.html), [June 2026 five-year refresh limit](https://static.developer.intuit.com/output_html/qbo/docs/release-notes/general-release-notes.html), [scope catalog](https://static.developer.intuit.com/output_html/qbo/docs/learn/scopes.html), [minor-version baseline](https://static.developer.intuit.com/output_html/qbo/docs/learn/explore-the-quickbooks-online-api/minor-versions.html), [report model and supported reports](https://static.developer.intuit.com/output_html/qbo/docs/workflows/run-reports.html), [official report XSD](https://github.com/intuit/QuickBooks-V3-Java-SDK/blob/master/ipp-v3-java-data/src/main/xsd/Report.xsd), [query language/pagination](https://static.developer.intuit.com/output_html/qbo/docs/learn/explore-the-quickbooks-online-api/data-queries.html), [CompanyInfo](https://developer.intuit.com/docs/api/accounting/CompanyInfo), [Invoice](https://developer.intuit.com/docs/api/accounting/invoice), and [limits/throttles](https://static.developer.intuit.com/output_html/qbo/docs/learn/limits-and-throttles.html).
