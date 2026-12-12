# Redash saved-query reporting

The `redash` package reads projected query/dashboard metadata and cached saved-query results.
All six named workflows issue one GET; none creates/edits SQL, refreshes a query, schedules execution or changes a dashboard.

## Connection and least authority

Prefer `redash-query-key`, using a query-scoped API key from the intended saved query.
The [official API guide](https://redash.io/help/user-guide/integrations-and-api/api/) distinguishes query keys, which can access only their query/results, from user keys, which inherit the user's permissions.
For permitted inventory and exact-result-ID reads, use the separate `redash-user-key` template and explicitly set operation option keyKind to user.
The default keyKind is query, which denies named inventory/user-only reads before any upstream request.
Neither the template name nor the local keyKind claim grants authority; Redash validates the actual key and data-source permissions.

Both templates place the key in `Authorization: Key <token>` using the existing header-prefix primitive.
The [official authentication implementation](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/authentication/__init__.py) confirms this header format and query-scoped route context.
The helpers never append api_key to a URL, return query API keys from metadata, or accept a browser cookie/session.
No login, key regeneration, key minting or secret administration is included.

Replace the reserved `https://tenant.invalid/api` base with the exact trusted HTTPS deployment API base before supplying credentials.
Set the identical apiBase option; a fixed organization/path prefix ending in /api is supported.
For example, configure `{ "apiBase": "https://tenant.invalid/api", "keyKind": "query", "queryIds": [1] }` after replacing the placeholder with the actual deployment.
queryIds defaults to empty and named query-ID reads require an explicitly approved ID in that list.
The router enforces the saved host/base, so changing an option cannot send the key elsewhere.
No global/region host or hosted-service availability is inferred from historical URL examples in the Redash guide.
Private deployments require operator-approved private-host access and reachable networking.
Named query-ID allowlists do not restrict native transport beyond the saved destination and the key's actual provider authority.

## Read workflows

| Operation | Route under `/api` | Credential/context |
| --- | --- | --- |
| `redash.queries.list` | `/queries` | Explicit user key, one metadata page. |
| `redash.queries.get` | `/queries/{queryId}` | Approved query ID and provider-authorized query/user key. |
| `redash.queries.cached` | `/queries/{queryId}/results` | Approved query ID; preferred query-key result route. |
| `redash.results.get` | `/query_results/{resultId}` | Explicit user key and known result ID. |
| `redash.dashboards.list` | `/dashboards` | Explicit user key, one metadata page. |
| `redash.dashboards.get` | `/dashboards/{dashboardSlug}?legacy=true` | Explicit user key and verified exact slug. |

The public API guide explicitly labels its endpoint list as V9-era documentation and warns that endpoints can change.
The selected current routes, envelopes, pagination and serializers were independently checked against the [official Redash source at commit f561a53dc55eeb3f20615be951560dc78bb23f4c](https://github.com/getredash/redash/tree/f561a53dc55eeb3f20615be951560dc78bb23f4c).
In particular, [query handlers](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/handlers/queries.py), [result handlers](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/handlers/query_results.py), [dashboard handlers](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/handlers/dashboards.py), and [pagination code](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/handlers/base.py) establish this bounded subset.
This evidence does not prove compatibility with every old or customized Redash deployment; verify the installed version before relying on it.

Query/dashboard lists accept page starting at 1, page_size 1-250 (default 25), and optional text q.
Responses preserve native count/page/page_size/results and supply nextPage only when count indicates another page.
No pages are fetched automatically, no returned URL is followed and no cursor is invented.
Concurrent changes can alter pages and totals; these calls are not a consistent snapshot.
An out-of-range provider page remains an HTTP error rather than being substituted with empty results.

Metadata projection excludes native query text, query API keys, parameter defaults/options, user records, dashboard text and full visualization definitions.
Query records retain identity, name, selected state/dates, tags, data-source ID and latest_query_data_id when present.
The cached result ID is evidence of an available recorded result, not a freshness guarantee.
Dashboard reads retain compact widget/visualization/query references rather than automatically retrieving every chart's data.
Dashboard inventory preserves `widgets: null` when widget details have not been loaded; this does not mean that the dashboard has no widgets.
An empty widget array means that the returned detail contains no widgets.
`redash.dashboards.get` accepts `dashboardSlug`, including a numeric slug, and selects Redash's legacy slug lookup explicitly.
It requires the returned displayed slug to equal the requested slug exactly.
In the pinned Redash version, the stored legacy lookup slug can differ from the displayed slug after a name change or a conflicting generated slug.
Such a response fails as `redash-invalid-response` because it does not verify the requested exact slug; the helper does not retry by ID or accept a different slug.
Names/descriptions and tags remain organization-specific potentially sensitive metadata.

## Cached results and freshness

`redash.queries.cached` reads the latest cached result for a saved non-parameterized query.
The [official result-download guide](https://redash.io/help/user-guide/querying/download-query-results/) states that the latest-results API does not support parameterized queries.
A missing/stale-query cache can produce a provider 404; the helper never converts that into a fresh execution or a successful empty table.
POST /queries/{id}/results can start execution and has cache/parameter semantics, but no named execution helper is supplied here.
The package deliberately accepts no SQL, max_age override, query refresh or parameterized execution request.

For a known result ID, `redash.results.get` uses a user key rather than pretending a query-scoped key can authenticate a route without query-ID context.
It verifies the returned result identity; query metadata get similarly verifies the requested query ID.
The returned query_result contains ID, column descriptors, row objects, optional data-source ID, runtime and retrieved_at.
Raw source SQL and query hashes are omitted, while supported report cell values/nulls retain their JSON shape and must be suitable for the Data App.
Both cached read operations reject integer cells outside JavaScript's exact range of -9007199254740991 through 9007199254740991, including integers nested in arrays or objects, as `redash-invalid-response`.
Return larger identifiers as text in the saved query and its cached result to preserve their exact digits; the helper preserves strings and does not convert rounded numeric cells to text.
The [official QueryResult model serializer](https://github.com/getredash/redash/blob/f561a53dc55eeb3f20615be951560dc78bb23f4c/redash/models/__init__.py) establishes that result envelope.
retrieved_at is when the provider result was obtained, not necessarily the source system's business-data freshness time.
No re-execution, cache-age guarantee, cross-query snapshot or currency/time-zone conversion is inferred.

Cached results have no documented row-pagination contract in this selected endpoint.
The helper therefore returns one complete decoded response within local bounds of 8 MiB, 10,000 rows and 500 columns, failing rather than silently truncating larger caches.
These are helper limits, not a provider maximum; use a deliberately smaller approved saved query or an independently verified native export contract for larger reports.
A successful read does not establish upstream query completeness, datasource permission equivalence or freshness beyond the preserved metadata.

## Failures, native coverage and verification

HTTP failures remain explicit safe errors; 429 uses redash-rate-limited with a valid Retry-After hint.
Malformed metadata/result envelopes, unexpected identities and excess page rows fail as redash-invalid-response.
The helper copies no provider error body or SQL into public errors and never retries.
Native access can reach wider documented reads within the saved base and credential authority, with its own version/privacy contracts.
No ad hoc SQL runner, query refresh, download-URL forwarding, job cancellation or content administration is exposed by these named reads.

`test/redash.test.ts` resolves all six operations through the real package registry and validated template with synthetic responses.
It checks exact GET paths, native pagination, cache row/null preservation, metadata/key/SQL projection, query allowlisting, query-key versus user-inventory restrictions, Key header placement, destination enforcement, invalid selectors and safe single-attempt cache absence/403/429/malformed failures.
Run `node --test test/redash.test.ts` and `npm run typecheck`.
No live deployment, API key, query execution, dashboard, cache or private result data was accessed.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
