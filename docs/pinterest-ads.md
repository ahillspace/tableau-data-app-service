# Pinterest Ads account reporting

The `pinterestadsProvider` package reads account/campaign metadata and bounded synchronous account/campaign analytics at the exact origin/base `https://api.pinterest.com/v5`.
The [official Pinterest OpenAPI](https://github.com/pinterest/api-description/blob/main/v5/openapi.yaml) currently identifies API description version 5.32.0; the wire base remains v5, not v5.32.0.
The developer documentation's API pages may require login to view full detail, so the published Pinterest-owned OpenAPI is the field/auth/parameter authority for this subset.
No Pinterest account, token, billed query, report job or ad mutation was used during verification.

Use `pinterest-ads` for a confidential registered OAuth app with ads:read only.
The preset uses `https://www.pinterest.com/oauth/`, form POST `https://api.pinterest.com/v5/oauth/token`, client_secret_basic, the service's state-bound callback, comma-separated scope mapping and normal Bearer placement.
The operator replaces the app ID placeholder and stores the app secret through the existing write-only application-secret interface.
This is a confidential authorization-code flow with no unsupported PKCE claim; the preset does not acquire an app, approval or elevated account role.
Only ads:read is requested, without ads:write, billing:write, pin, board or account-write scopes.
API app eligibility/access approval and the token holder's account/Business Access role remain provider prerequisites.

The [current OAuth schema](https://github.com/pinterest/api-description/blob/main/v5/openapi.yaml) documents continuous refresh tokens and the retirement of legacy 365-day refresh tokens.
The preset sends continuous_refresh=true for older-app compatibility; current apps receive continuous refresh tokens automatically.
Successful renewal uses the returned replacement refresh token and access-token expires_in through the actual protocol engine; it does not hardcode a permanent access token or legacy one-year refresh lifetime.
An expired/revoked refresh grant or changed app secret can require operator repair or viewer reconnect; no automatic sign-up, permission upgrade or business-request retry occurs.
The separate `pinterest-ads-token` preset seals a pre-issued Bearer token for a workflow that obtains/renews it independently, with no automatic OAuth renewal.
The OAuth preset is personal by default; shared ownership can use an operator-authorized account for its definition audience.

| Operation | GET path | Binding options |
| --- | --- | --- |
| `pinterest-ads.accounts.list` | `/ad_accounts` | Empty options |
| `pinterest-ads.campaigns.list` | `/ad_accounts/{id}/campaigns` | adAccountId |
| `pinterest-ads.account-analytics.query` | `/ad_accounts/{id}/analytics` | adAccountId |
| `pinterest-ads.campaign-analytics.query` | `/ad_accounts/{id}/campaigns/analytics` | adAccountId |

Account discovery includes shared accounts and retains available ID, currency, timezone and permissions while excluding owner details.
Metadata response bodies can contain those owner details before local projection; this is not a server-side field-selection guarantee.
Select the account explicitly and bind subsequent reads to its numeric ID.
The API requires ownership or an appropriate Business Access role, such as Admin, Analyst or Campaign Manager; supplying an ID does not grant authority.
Returned campaign/account identity must match the bound/requested IDs.
Campaign metadata reads ACTIVE, PAUSED and ARCHIVED states explicitly, not draft/deleted-draft history, and returns safe spend-cap values without mutating them.

```ts
const accounts = await service.capability("pinterest-ads", "pinterest-ads.accounts.list", {pageSize:20});
// Operator binds the explicitly selected adAccountId for analytics.
const report = await service.capability("pinterest-ads", "pinterest-ads.account-analytics.query", {
  startDate:"2026-11-01",endDate:"2026-11-07",granularity:"DAY",
  clickWindowDays:30,engagementWindowDays:30,viewWindowDays:1,
  conversionReportTime:"TIME_OF_AD_ACTION",reportingTimezone:"PINTEREST_TIME_ZONE",
});
render(accounts, report);
```

Metadata lists use page_size 1-100 and an opaque bookmark.
Pass a returned bookmark unchanged with the same operation, account, page size and token authority, stopping when bookmark=null.
No bookmark or returned URL is followed as a destination, and the service does not automatically enumerate pages.
List results are mutable rather than a snapshot; reconcile IDs if metadata changes during extraction.

Synchronous analytics requires explicit dates, DAY or TOTAL granularity and at most 31 inclusive dates locally.
The [campaign analytics reference](https://developer.pinterest.com/docs/api/v5/campaigns-analytics/) documents the provider's shorter synchronous historical lookback: currently up to 90 days before the current UTC date for non-hourly reports.
The provider enforces that changing lookback and other temporal availability rules; a locally valid old date range is not a promise that Pinterest can serve it.
The campaign operation requires 1-10 explicit campaign IDs and fixes aggregate_report_rows=false, avoiding an ambiguous aggregate without campaign identity.
Account output is capped at 31 rows, campaign output at 310, and dates/IDs are validated against the selection.
These analytics endpoints return a bounded array, not a bookmark page; partition dates/campaign sets deliberately rather than inventing a row cursor.
Every invocation sends one GET and decodes at most 8 MiB JSON, without retries, polling or report/export creation.

Fixed analytics columns are account/campaign identity, spend in micro currency, paid impressions, total clickthroughs, total conversions and CTR.
Missing/null metrics remain missing/null, rather than becoming measured zeros.
The [official reporting guide](https://developers.pinterest.com/docs/analytics-and-reports/ads-reporting/) and [metrics glossary](https://developer.pinterest.com/docs/analytics-and-reports/metrics-glossary/) define each field.
Despite its name, SPEND_IN_MICRO_DOLLAR is millionths of the advertiser account's currency, not always USD.
Join account metadata to obtain that currency, retain the raw integer/decimal representation and divide by 1,000,000 only when presenting currency units deliberately.
Safe numeric integers and integer strings are preserved; values outside exact JavaScript integer range must arrive as strings or fail validation rather than being silently rounded.
Campaign spend caps and actual attributed spend are different quantities.
Do not sum overlapping paid/earned/conversion metrics, treat total conversions as unique verified purchases or infer monetary value from a missing value column.

Click/engagement/view windows are explicit request parameters, with documented supported day values; defaults are 30/30/1.
conversionReportTime selects ad-action or conversion reporting time.
requestedAttribution echoes the parameters sent, not an independently attested effective configuration; prior conversion tags can use their defined attribution windows.
PINTEREST_TIME_ZONE currently denotes the provider's default UTC reporting mode, while AD_ACCOUNT_TIME_ZONE requires a configured account timezone and can fail otherwise.
Retain timezone/attribution/extraction context when comparing reports, and expect delayed/backfilled or revised conversion data.
No cross-platform comparability, causal lift or certified billing result is inferred from these values.

For larger/older reporting, the official v5 async route is POST `/ad_accounts/{id}/reports` with a JSON body, then GET that route with the returned report token.
The current specification documents non-hourly async history up to 914 days with a maximum 186-day request window; availability still depends on dataset/account/granularity.
Polling can produce a report URL/capability, which is deliberately excluded from these named operations.
No report token, external download host, signed result URL or unbounded export is returned/followed automatically.
Use a separately designed bounded native job/status/download workflow if needed, preserving the selected account and protecting returned report credentials.
Observe current endpoint-specific rate limits and app entitlements rather than treating a local response cap as an unlimited quota.

Fixtures verify all four reporting paths, ownership projection, opaque bookmarks, micro-currency preservation, requested attribution, wrong-ID/time/boundary errors and HTTP 429.
Synthetic OAuth tests exercise the actual form/client-secret-Basic exchange and renewal functions, including replacement refresh token, expiry and ads:read mapping.
They use no real app/account credentials and do not establish live OAuth approval, token lifetime, attribution completeness or account permissions.
