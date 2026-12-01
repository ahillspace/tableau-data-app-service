# Honeycomb aggregate query lifecycle

`honeycombProvider` supplies three bounded query lifecycle operations.
Use `honeycomb-us-configuration-key` for `https://api.honeycomb.io/1` or `honeycomb-eu-configuration-key` for `https://api.eu1.honeycomb.io/1` and bind the matching region in operation settings.
These are the current public OpenAPI servers; no arbitrary regional alias or tenant host is accepted.
The connection engine places a sealed Configuration Key token in `X-Honeycomb-Team`.
The key needs Manage Queries and Columns for specifications and also Run Queries for query results.
Query Data is an Enterprise-plan feature; a valid key alone does not establish entitlement.
See [current official OpenAPI](https://docs.honeycomb.io/api/openapi-public.yaml), [API introduction](https://docs.honeycomb.io/api/introduction) and [authentication](https://docs.honeycomb.io/api/authentication).

Bind one dataset slug, allowed aggregate columns and allowed business breakdowns.
Environment-wide `__all__` is rejected.
The default column and breakdown allowlists are empty, so COUNT without grouping is the initial permitted report.
Avoid user identifiers or other sensitive values in the breakdown allowlist.
No credentials, dataset override, arbitrary derived expression, filter text or result-download URL is accepted in input.

1. `honeycomb.queries.create` posts a specification to `/queries/{dataset}` and returns a confirmed queryId with outcome specified.
2. `honeycomb.results.create` takes that queryId, reads and validates its saved specification, then posts `/query_results/{dataset}` and returns a confirmed resultId and pending/complete/failed outcome.
3. `honeycomb.results.get` takes resultId and reads `/query_results/{dataset}/{resultId}` once.

Creating a specification does not execute it.
Creating a result explicitly starts provider-side query processing, which can consume provider quota; it does not export data, modify telemetry or notify recipients.
No step automatically starts another query, polls, retries or recreates an uncertain result.
If a transport failure occurs during a POST, its execution may be unknown; inspect Honeycomb before resubmitting.
Keep confirmed IDs from successful earlier steps for recovery.
Location/UI/image links are neither followed nor returned, so tokens cannot be forwarded to unrelated recipients.

Specifications support COUNT or AVG/SUM/MIN/MAX of an allowlisted column, up to ten calculations and two allowlisted breakdowns, a relative time_range of 60 seconds to seven days, and limit 1-1,000.
Saved specifications are validated before execution and again before result delivery.
The package rejects richer saved queries containing formulas, non-empty filters/havings/calculated fields, comparison queries, unsupported operations or unapproved columns instead of presenting them as approved reports.
Some documented server-default fields are accepted, including empty filter/order arrays and false usage_mode.
Existing-query compatibility is intentionally narrower than native Honeycomb query syntax.

The API only creates query results for events in the past seven days and limits query execution to ten seconds.
It rounds effective times to minute, five-minute, fifteen-minute or thirty-minute boundaries depending on duration.
Read returned query timing when comparing with UI results; the input time window is not a promise of second-level precision.
Creation is limited by the provider to ten results per minute, with tighter limits for relational fields; this package does not enable relational queries.
See the Query Data restrictions in the [official schema](https://docs.honeycomb.io/api/openapi-public.yaml).

Execution requests disable time series, totals and other-by-aggregate output and request at most 1,000 aggregate result rows.
Responses project only aggregate data cells and IDs, without query text, UI links or raw event traces.
A full query/result limit sets limitReached; there is no fabricated cursor or total count, and narrower breakdowns or windows may be needed.
Sampling corrections remain Honeycomb's default behavior because usage_mode is not enabled.

A pending result never becomes a successful empty cached report.
The package requires complete plus data for a complete result.
Honeycomb can return HTTP 200 with complete true and an error string; that becomes outcome failed with a fixed safe error message and no result rows.
Contradictory states, missing data, unsupported response queries, wrong IDs, malformed cells and oversized results fail explicitly.
HTTP errors and 429 preserve safe status/Retry-After metadata without automatic retries; the shared JSON reader caps bodies at 8 MiB.
The service should treat only outcome complete as successful report data when applying its own cache policy.

The definition audience can use the Configuration Key at the configured regional API base for queries and other management actions enabled by the key.
Limit the key’s environment and permissions and choose sites trusted with all actions it grants.
No ingestion, triggers, recipients, key administration or external export is implemented here.

`test/honeycomb.test.ts` provides nine synthetic tests over both real regional templates, all three lifecycle paths, preflight query restrictions, HTTP200 failure, pending/empty-complete distinctions, identity checks, row bounds and safe errors.
No live key, paid query execution, tenant data or Enterprise entitlement was exercised.
