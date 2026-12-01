# Adobe Analytics 2.0 reporting

`adobeAnalyticsProvider` exposes six company-bound read/report operations at the fixed `https://analytics.adobe.io` destination.
Use the `adobe-analytics` preset with an Adobe Developer Console OAuth Server-to-Server credential and an Analytics product profile containing only the report suites and components this application requires.
The preset's IMS endpoint is `https://ims-na1.adobelogin.com/ims/token/v3`, using the existing shared client-credentials form grant with `client_secret_post`.
Copy the credential's exact comma-separated scope list from Developer Console rather than treating the preset's example scopes as an authority grant.
Configure its client ID and enter the client secret through TDAS's sealed shared machine credential form.
Product-profile permissions remain necessary even when IMS successfully issues a token.
This package does not use the retired JWT service-account grant, acquire user OAuth consent or configure a preissued static token.

The broker's `bearer-client-id` placement sends `Authorization: Bearer <sealed IMS token>` and `x-api-key: <configured OAuth client ID>` independently.
The API key here is Adobe's client identifier, not the client secret.
Neither operation input nor public binding options accept a token, client secret or API key override.
The coordinator owns this shared placement; package tests exercise duplicate replacement with synthetic credentials.

Every operation binds a non-secret `companyId` and `reportSuiteId` in operator options.
The company ID is the Analytics global company ID, not an IMS organization ID ending in `@AdobeOrg`.
`adobe-analytics.company.get` calls `/discovery/me` but returns only the approved company's ID/name, failing when it is absent.
All other routes include that company ID in `/api/{companyId}/...` and send the same `x-global-company-id` context.
Callers cannot replace the company, suite, dimension, metrics or optional segment through report input.
Native routing permissions and audiences must independently restrict broader API access.

- `adobe-analytics.report-suites.list`: one array-shaped page from `/reportsuites/collections/suites`, explicitly filtered to the approved report suite ID with `rsids`.
- `adobe-analytics.dimensions.list`: suite-specific dimension metadata, with no arbitrary expansion or content query.
- `adobe-analytics.metrics.list`: suite-specific metric metadata, separate from calculated-metric creation or administration.
- `adobe-analytics.segments.get`: one explicitly bound `segmentId`'s ID/name/parent suite metadata, omitting definition and owner details.
- `adobe-analytics.reports.run`: one ranked aggregate report from `POST /reports`, with fixed suite, dimension, up to ten fixed metrics and optional fixed segment.

The report input accepts only an absolute `from`/`to` datetime range, page and limit.
Use an increasing range of at most 366 days and 1-100 rows per page.
The helper converts UTC-formatted input into Adobe's documented absolute range syntax without a trailing timezone suffix; Analytics evaluates the date range using the report suite's timezone.
Do not interpret these values as an independent UTC event-time filter when the suite timezone differs.
Relative date formulas, arbitrary filters, visitor profiles, nested breakdowns, anomaly requests, export destinations and writes are not exposed.
The default dimension is `variables/daterangeday` and default metric is `metrics/pageviews`; operators can approve other component IDs after checking their content and authority.
A dimension can contain sensitive strings, so selecting a safe reporting dimension is an operator responsibility.

Results preserve native report columns, nullable numeric cells, dimension item IDs/values, totals, `number`, `lastPage`, counts and `totalPages`.
Column IDs, requested page, dimension identity, row count and cell width are validated rather than silently relabeling a changed report.
Documented `columns.columnErrors` produce `outcome: partial` with safe error codes; provider descriptions are omitted.
Missing/malformed reports and HTTP failures fail explicitly, and shared 429 errors retain safe retry hints without automatic replay.
The helper returns `nextPage` only from the native report's `lastPage` state.
Suite discovery returns a candidate next page when the filtered array fills the limit because that endpoint's array envelope has no proven total; it can lead to an empty page.
Dimension and metric responses are unpaginated arrays, locally capped at 5,000 entries; the helper fails above that bound and does not claim a truncated list is complete.
Segment listing/search and administrative expansions remain available only through independently authorized native access, not a fabricated paginated named contract.

Sources: [Analytics permissions and authentication](https://developer.adobe.com/analytics-apis/docs/2.0/guides/), [IMS server-to-server token protocol](https://developer.adobe.com/developer-console/docs/guides/authentication/ServerToServerAuthentication/implementation), [company discovery](https://developer.adobe.com/analytics-apis/docs/2.0/guides/use-cases/curl), [report suites](https://developer.adobe.com/analytics-apis/docs/2.0/guides/endpoints/report-suites), [dimensions](https://developer.adobe.com/analytics-apis/docs/2.0/guides/endpoints/dimensions/), [metrics](https://developer.adobe.com/analytics-apis/docs/2.0/guides/endpoints/metrics/), [segments](https://developer.adobe.com/analytics-apis/docs/2.0/guides/endpoints/segments/), [report examples](https://developer.adobe.com/analytics-apis/docs/2.0/guides/endpoints/reports/examples), and [official OpenAPI report column errors](https://github.com/AdobeDocs/analytics-2.0-apis/blob/main/static/swagger.json).
Synthetic wire, column-error, metadata, binding and credential-placement checks are in `test/adobe-analytics.test.ts`.
No live Adobe account, IMS exchange, private suite or report was accessed.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
