# Brevo campaign and aggregate email reporting

The `brevo` package reads campaign metadata/global reports and aggregate transactional email statistics.
It does not send campaigns or transactional messages, send report emails, export contacts, retrieve recipient event histories or edit content.

## Setup and destination

Use `brevo-api-key` with a static v3 API key, placed exactly on the `api-key` header.
The saved and named-request base is `https://api.brevo.com/v3`.
The official endpoint references use that base; the package does not invent regional host alternatives or infer data residency from a hostname.
Use a dedicated key and provider/account restrictions appropriate to your organization.
The local read-only helper does not turn an API key with broader privileges into a read-only database credential.
The API key remains authoritative for native transport access under the saved base.
No key generation or administration is exposed.

The current endpoint documentation also describes OAuth client_credentials Bearer access.
This package deliberately supplies the documented static API-key route; it does not claim OAuth acquisition, scopes or refresh behavior without a separately configured integration.
Operation options are empty, and neither a query nor a returned link can change the fixed destination.
The [campaign reference](https://developers.brevo.com/reference/get-email-campaign) and [transactional aggregate reference](https://developers.brevo.com/reference/get-aggregated-smtp-report) establish the API base and header authentication.

## Named operations

| Operation | GET route under `/v3` | Input and output |
| --- | --- | --- |
| `brevo.campaigns.list` | `/emailCampaigns` | One page of sent campaigns within explicit sent-time bounds, projected metadata/global counters and optional native count. |
| `brevo.campaigns.report` | `/emailCampaigns/{campaignId}` | One campaign's metadata and global report. |
| `brevo.transactional.aggregate` | `/smtp/statistics/aggregatedReport` | Native total counters/range for an explicit calendar period and optional tag. |
| `brevo.transactional.daily` | `/smtp/statistics/reports` | One page of native daily counters for an explicit calendar period and optional tag. |

Every result includes `httpStatus`, projected `result` and nullable `nextOffset`.
The [campaign list documentation](https://developers.brevo.com/reference/get-email-campaigns), [single campaign report](https://developers.brevo.com/reference/get-email-campaign), [aggregate transactional report](https://developers.brevo.com/reference/get-aggregated-smtp-report), and [daily transactional report](https://developers.brevo.com/reference/get-smtp-report) are the parameter/envelope sources.

Campaign calls always request `statistics=globalStats` and `excludeHtmlContent=true`.
The helper projects away any HTML/text content, subject, sender/reply-to addresses, contact/list targeting, link URLs, browser/domain breakdowns and non-global statistics even if returned by the provider.
Retained fields include ID, name, status, type, optional creation/modification/scheduled/sent times and global numeric counters.
Campaign names are organization-specific and can still be sensitive.
Optional missing report fields remain absent rather than zero-filled.
A SID-style string is not used here: campaign IDs are positive safe integers.

For a sent-campaign inventory, call `{ "startDate": "2026-01-01T00:00:00Z", "endDate": "2026-01-08T00:00:00Z", "limit": 50, "offset": 0 }`.
The helper fixes `status=sent` so the documented sent-time filters remain applicable, rather than combining date filters with unsupported draft/status semantics.
Both timestamp bounds are required, parsed with offsets and compared chronologically.
The local range is shorter than 730 days, within the documented two-year maximum; Brevo also rejects future dates.
The bounds select campaigns by sent time; they are not an event-time filter on every counter in each campaign report.
List statistics cover events from the last six months according to the endpoint documentation.
For an older campaign use its explicit single report, as recommended by Brevo, and do not assume list/global statistics are lifetime totals.
There is no fabricated campaign snapshot or equivalence between list statistics and a separately retrieved report.

Campaign list size is 1-100 (default 50), offset is bounded locally to 1,000,000, and sort is asc/desc (default desc).
A full page yields a candidate next offset unless the returned native count shows that offset is at or beyond the end.
No more pages are fetched automatically; count/pages can change concurrently.
The single report verifies the returned campaign ID against the requested ID.
The endpoint called sendReport is a mutation that emails a report and is not used by this package.

## Fixed-period transactional reports

For aggregate statistics, call `{ "startDate": "2026-01-01", "endDate": "2026-01-07" }`.
Both are explicit valid calendar dates, with an ordered span of at most 90 inclusive days locally.
The helper does not use the moving `days` parameter or the provider's default trailing window, making the requested period recordable with exported reports.
The native range label is preserved; no undocumented time-zone conversion or date-boundary reinterpretation is performed.
Optional `tag` limits the provider's aggregate report.

Daily statistics similarly require both dates, with a conservative local maximum of 30 inclusive days.
This matches the documented daily endpoint's bounded trailing-period behavior without claiming that an arbitrary older deployment supports every custom range.
Daily page size is 1-30 (default 10), offset is locally bounded to 1,000,000, and sort defaults asc.
A full page returns a candidate offset; there is no invented total or automatic pagination.
Native daily dates remain attached to their counters and missing dates are not filled with zero.

Counters include requests, delivered, opens/uniqueOpens, clicks/uniqueClicks, hard/soft bounces, blocked, invalid, spam reports and unsubscribed where present.
These are aggregate transactional metrics, distinct from marketing campaign globals and from raw recipient events.
The helper does not sum unique counters across days or infer rates, human readership or exact cross-period distinctness.
Privacy proxies and provider tracking semantics affect engagement interpretation; report native metric names and periods rather than silently renaming them to conversions.
A recent/current period can continue changing, and several API calls are not a consistent snapshot.

## Failures, native access and verification

HTTP 429 becomes `brevo-rate-limited` with a valid Retry-After hint; other HTTP failures preserve upstream status through safe errors.
Malformed successful envelopes, excess page rows and mismatched campaign IDs fail as `brevo-invalid-response`.
No provider error body is copied into public errors.
The shared reader enforces an 8 MiB JSON response bound and never retries automatically.
Native requests can use other documented read APIs within the saved base and credential authority, with their own privacy, period and response contracts.
The named package does not expose contacts, address-level SMTP events, content or report-email sending.

`test/brevo.test.ts` resolves all four operations through the real registered package and validated template using synthetic responses.
It checks exact routes, global-stat/HTML-exclusion parameters, projection, native counters and date labels, pagination/count behavior, bounded periods with offset timestamps, campaign identity, API-key placement, destination enforcement and safe single-attempt 403/429/malformed failures.
Run `node --test test/brevo.test.ts` and `npm run typecheck`.
No live account, credentials, messages, contacts, external sends or runtime permissions were used.
