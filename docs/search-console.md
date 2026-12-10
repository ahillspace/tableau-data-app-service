# Google Search Console reporting

The `search-console` package reads Search Console properties, submitted sitemaps, search-performance rows and indexed URL status.
It does not add/delete properties, submit/delete sitemaps, request indexing or fetch website URLs.

## OAuth and fixed destinations

Use `google-search-console`, which reuses the existing Google authorization-code, S256 PKCE, confidential-client token exchange and refresh-token mapping.
Create a Google OAuth web client, register the service's callback and enable Search Console API access in the intended Cloud project.
The only requested scope is `https://www.googleapis.com/auth/webmasters.readonly`.
The [authorization guide](https://developers.google.com/webmaster-tools/v1/how-tos/authorizing) documents user OAuth and read-only versus read/write scopes.
An API key alone is not private Search Console authorization.
No service-account template is claimed here without separately establishing the required property/user access route.
OAuth client secrets, refresh tokens and access tokens stay in the service's existing credential custody; the Data App receives no token.

The only data origin is `https://searchconsole.googleapis.com`.
This is the root/base origin published by Google's [current Search Console v1 discovery document](https://searchconsole.googleapis.com/$discovery/rest?version=v1), covering both `/webmasters/v3` resources and `/v1/urlInspection`.
Some method-page examples retain the older `www.googleapis.com/webmasters/v3` service alias; this template deliberately binds the current service-specific origin instead of granting both origins.
No siteUrl, sitemap URL, inspection URL or response link becomes a credential destination.
There are no arbitrary host or region options.

Configure `sites` with the exact property identifiers approved for this binding, for example `{ "sites": ["sc-domain:example.com", "https://example.com/reports/"] }`.
The default empty list permits discovery but denies per-property named reads before any upstream request.
A domain property uses sc-domain:domain; a URL-prefix property must include the exact protocol/host/path and trailing slash as registered in Search Console.
Do not derive one property from another by adding/removing a protocol, www prefix or path.
The provider OAuth user's property role remains authoritative, and the named allowlist does not narrow native traffic beyond the connection's actual credentials/destination.

## Named operations

| Operation | Request | Output |
| --- | --- | --- |
| `search-console.sites.list` | `GET /webmasters/v3/sites` | OAuth-visible property identifiers and permission levels. |
| `search-console.sites.get` | `GET /webmasters/v3/sites/{siteUrl}` | One allowlisted property's native permission record. |
| `search-console.sitemaps.list` | `GET /webmasters/v3/sites/{siteUrl}/sitemaps` | Submitted sitemap metadata, optionally beneath sitemapIndex. |
| `search-console.sitemaps.get` | `GET /webmasters/v3/sites/{siteUrl}/sitemaps/{feedpath}` | One submitted sitemap's status/content counters. |
| `search-console.analytics.query` | `POST /webmasters/v3/sites/{siteUrl}/searchAnalytics/query` | One top-row analytics page and incomplete-data metadata. |
| `search-console.urls.inspect` | `POST /v1/urlInspection/index:inspect` | Selected status of one URL in Google's index. |

Property and sitemap path values are encoded as complete path segments exactly once.
Sitemap int64 counts remain strings to avoid losing numeric precision.
Sites and sitemaps have no invented cursor/page contract; each call reads one bounded native response.
The current discovery document is the source for all six methods, scopes, request/response fields and canonical enum spellings.
Native string permission/status values remain unchanged in results rather than being reinterpreted as local authorization.

## Search Analytics contract

Provide explicit inclusive startDate/endDate calendar dates in YYYY-MM-DD form, measured in Pacific time as documented by the [query reference](https://developers.google.com/webmaster-tools/v1/searchanalytics/query).
The local span is bounded to 366 inclusive days; provider retention, resource/load quotas and availability can be stricter.
For example:

```json
{
  "siteUrl": "sc-domain:example.com",
  "startDate": "2026-01-01",
  "endDate": "2026-01-07",
  "dimensions": ["DATE"],
  "type": "WEB",
  "dataState": "FINAL",
  "rowLimit": 1000,
  "startRow": 0
}
```

The helper uses the canonical uppercase enum names from the current discovery schema, including WEB/IMAGE/VIDEO/NEWS/DISCOVER/GOOGLE_NEWS/WEB_MULTIMODAL, FINAL/ALL/HOURLY_ALL and AUTO/BY_PROPERTY/BY_PAGE.
Dimension order determines the keys order in each row; repeated dimensions are rejected.
HOUR requires HOURLY_ALL and at most ten inclusive days locally, matching the discovery document's hourly-data availability contract.
Filters accept explicit dimension/operator/expression objects and become one AND group; no unsupported OR grouping is invented.
Filter dimensions include query, page, country, device, search appearance and current branded classification where the provider supports it.
Operators include equality, containment and RE2-compatible inclusion/exclusion regex; the provider validates regex and search-type compatibility.
The helper does not re-run regex locally with a different engine.
BY_PROPERTY cannot group/filter by PAGE and that combination is rejected before the request.

Returned rows retain keys, clicks, impressions, ctr and position without changing units, filling absent dates or recomputing rates.
Missing dates can mean no data and are not synthesized as zero.
responseAggregationType remains native, and metadata.firstIncompleteDate / firstIncompleteHour is preserved.
ALL/HOURLY_ALL can include changing recent data; FINAL requests finalized data but is not a promise of complete underlying query coverage.
Timestamp/date labels retain Pacific-time meaning, not UTC-midnight reinterpretation.

rowLimit is 1-25,000, default 1,000; startRow is nonnegative and bounded locally to 1,000,000.
A full page yields a candidate nextStartRow; repeat the exact property/date/dimension/filter/data-state contract with that offset.
Stop at a short/empty provider page; an exact page-size boundary can require one final empty call, as described in the [analytics how-to](https://developers.google.com/webmaster-tools/v1/how-tos/search_analytics).
No automatic pagination occurs and no total count or stable snapshot is invented.
Search Console explicitly returns top rows subject to internal limitations rather than guaranteeing every underlying row.
Ranking ties can have arbitrary order, so full-page continuation is not a complete warehouse export or a deduplication guarantee.
Use daily partitioning and record your query contract when appropriate, while retaining this coverage limit.

## Inspection, quotas and failures

URL inspection requires an allowlisted site and one fully qualified inspectionUrl within that property's domain/prefix.
The helper validates the domain/prefix relationship, rejects URL credentials/fragments and sends the value only to Google's inspection API.
Optional languageCode defaults en-US.
The [inspection reference](https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect) states that only the indexed version is available; this is not a live crawl, live indexability test or request to index a page.
Output preserves selected verdict, coverage, robots/indexing/fetch state, crawl time, canonical URLs and sitemap/referrer evidence when present.
Optional missing evidence is not turned into a fabricated PASS/FAIL result.
Response links are data only and are never requested.

The [usage-limit guide](https://developers.google.com/webmaster-tools/limits) separates site/user/project request limits and Search Analytics load quotas from URL Inspection quotas.
Coordinate callers against shared property/project budgets; page/query filters and long date spans can increase load.
HTTP 429 becomes searchconsole-rate-limited with a valid Retry-After hint.
Other HTTP failures preserve upstream status via safe errors; a provider 403 quota/access response is not reclassified without reliable body evidence.
Malformed/oversized responses fail explicitly and raw provider messages are not copied into errors.
The shared reader bounds JSON at 8 MiB and never retries automatically.

## Verification

`test/search-console.test.ts` resolves all six operations through the real package registry and validated Google OAuth template with synthetic responses.
It checks current service routes, complete property/sitemap segment encoding, canonical request enums, AND filters, date/hour/aggregation conflicts, property allowlisting, URL membership, native row/incomplete metadata, page candidates, OAuth scope/Bearer custody, destination enforcement and safe single-attempt 403/429/malformed failures.
Run `node --test test/search-console.test.ts` and `npm run typecheck`.
No live property, OAuth account, sitemap fetch, URL crawl, inspection quota or private search data was used.

A full page whose continuation exceeds the local offset bound returns `limitReached: true` and `nextStartRow: null`.
This indicates local truncation rather than confirmed upstream completion.
