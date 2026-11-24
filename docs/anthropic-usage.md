# Anthropic organization usage and costs

`anthropicUsageProvider` provides three organization reporting reads through the separate `anthropic-usage` shared connection.
Store a dedicated eligible organization Admin API key in the sealed token form; the preset places it in `x-api-key`.
It is not attached to an inference preset or allowed to call `/v1/messages`, key/user administration or general organization APIs.
Its three literal API bases are `/v1/organizations/analytics/usage`, `/v1/organizations/analytics/cost` and `/v1/organizations/usage_report/claude_code` on `https://api.anthropic.com`.
Native method/audience rules must independently keep access read-only within those routes.
The service does not create an admin credential, elevate a workspace inference key or perform OAuth/WIF acquisition.

The current Usage and Cost Analytics API is beta and is preferred over the legacy `/usage_report/messages` and `/cost_report` endpoints for new integrations.
`anthropic-usage.usage` reads `/analytics/usage`; `anthropic-usage.cost` reads `/analytics/cost`.
Both requests set `anthropic-version: 2026-10-21` and `anthropic-beta: analytics-usage-cost-2026-08-24`, matching the current official examples and SDK surface.
For Claude Console organizations, use an Admin API credential with the necessary organization authority, not a workspace-scoped key.
Eligible Claude Enterprise organizations instead use a `read:analytics` key created by the primary owner after the Analytics API is enabled.
That availability does not imply a Claude Console Admin key exists for an Enterprise parent organization, or that its key is eligible for the separate Console Claude Code report.
AWS/Google partner authentication, sovereign origins, legacy Enterprise report paths and general admin surfaces are not configured by this preset.

For usage/cost operations, bind optional `workspaceIds` (up to 20), optional product filters and up to four `groupBy` dimensions from model, workspace, service tier and product.
The supported product subset is `messages_api`, `message_batches_api` and `claude_code`; omit the filter for all products visible to the credential.
App input cannot replace those filters or request actor/user/API-key identity grouping.
Results project only the approved business dimension fields and token/request metrics; unexpected actor, profile, key, Slack or session identifiers are omitted.
A workspace filter and workspace grouping are independent, so a filtered but ungrouped workspace dimension can remain null.
An API key's organization is the ultimate authorization boundary; a public filter does not reduce the underlying key's native authority.

Input uses inclusive `starting_at`, exclusive `ending_at`, `limit` 1-100 and an opaque `page` cursor.
The helper requires UTC-midnight boundaries on or after January 1, 2026 and a range of at most 31 days, fixes `time_bucket_width=1d` and requests ascending time order.
The input schema accepts no arbitrary query or organization override.
The provider also restricts the start to its last 365 days; that moving retention boundary remains enforced upstream.
Rows cover UTC buckets, and buckets with no usage can be absent rather than zero-valued records.
The helper does not synthesize zero rows or claim a single page is a full report.
Only the four ordinary group dimensions are exposed; cost_type/token_type fan-out, where provider limit does not bound expanded rows, is deliberately excluded.
Each call returns one bounded page, with native `has_more`, `next_page` and `data_refreshed_at`; there is no automatic traversal or replay.

Freshness is explicit: `unavailable` means the provider has no snapshot yet, `possibly-incomplete` means its refresh time precedes the requested end, and `covered-through-end` only means the snapshot reaches that boundary.
Even a covered snapshot can be revised as late events and reconciliation arrive; it is not a final invoice guarantee.
Anthropic documents typical refresh within four hours, sometimes 24 hours, and revisions until roughly seven days after month end.
Every page of a provider pagination session shares its snapshot; do not merge unrelated sessions as an immutable ledger.

Cost `amount` and `list_amount` are preserved as decimal strings in USD cents with six decimal places.
For example, `"41280.000000"` means USD 412.80, not USD 41,280.
`amount` is post-discount and before credits; `list_amount` is list price.
The helper neither converts these values through binary floating point nor sums currencies, overlapping groups, discounts or credits.
Priority commitment-covered token usage can have zero reported token cost while its separately billed commitment fee is absent.
Requests can have provider-specific event meanings, such as execution spans; do not equate every metric to an HTTP inference call.

`anthropic-usage.claude-code.daily` reads the separately documented daily Claude Code endpoint with `anthropic-version` but no analytics beta header.
Bind an exact `organizationId` UUID in operator options and request one UTC `starting_at` date plus `limit`/`page`.
This endpoint does not support the new analytics workspace/product/group filters, and those overrides are rejected rather than silently ignored.
It covers Claude Code usage authenticated against the Claude Console organization and returns native daily aggregate records split by actor and environment/customer/subscription/remote dimensions.
The named projection removes actor emails/key names while retaining core session/code-change/commit/PR metrics and per-model token/estimated-cost breakdowns.
There can be multiple deidentified records with the same visible dimensions; do not count rows as unique developers or claim a partial page is an organization total.
Tool-action acceptance details, prompts, file paths and actor identifiers are omitted.
The provider documents up to a one-hour delay and no new-analytics snapshot field, so this operation reports freshness as `not-reported`.
Its per-model `estimated_cost.amount` is a native numeric estimate in USD cents, explicitly labeled separately from the new API's decimal-string reconciled cost fields.
Neither this estimate nor the API cost report is a Claude seat/subscription invoice or proof of remaining included allowance.

Mismatched organization/day/workspace, wrong monetary currency, malformed timestamps/envelopes, missing/repeated cursors and oversized pages fail explicitly.
HTTP errors and 429 hints use the bounded shared reader without raw body disclosure or automatic retries.
No inference, production key, real organization or paid call was used.

Sources: [current Usage and Cost Analytics API, beta contract, cents, filters and freshness](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api), [Claude Code daily report, identity dimensions and estimated cents](https://platform.claude.com/docs/en/manage-claude/claude-code-analytics-api), [legacy API distinction](https://platform.claude.com/docs/en/manage-claude/usage-cost-api), and [official SDK typed beta analytics surface](https://github.com/anthropics/anthropic-sdk-python/tree/main/src/anthropic/types/beta/organization/analytics).
Synthetic tests in `test/anthropic-usage.test.ts` cover exact restricted paths/headers, snapshot/cursor data, privacy projections, decimal precision and currency/identity/error boundaries.
