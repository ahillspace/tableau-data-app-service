# OpenAI organization API usage and costs

`openaiUsageProvider` supplies two read-only organization reporting operations through the separate `openai-usage` template.
Configure an organization Admin API key in the sealed shared Bearer credential form, using an admin reader with the minimum reporting authority your organization supports.
Do not attach this package to an inference connection or use a model/project key as an assumed organization reporting credential.
The shipped API bases are restricted to `/v1/organization/usage` and `/v1/organization/costs`; general organization administration and inference routes are outside them.
The Admin key belongs to its organization; this helper does not impersonate a different organization or discover user/key identities.
Native method/audience permissions must independently restrict the connection to the intended read surface.

`openai-usage.completions` calls `GET /v1/organization/usage/completions` and returns token/request counts with optional model, project, batch and service-tier dimensions.
This is the documented completions usage family, not a claim to enumerate every OpenAI product or all billable line items.
`openai-usage.costs` calls `GET /v1/organization/costs` and returns native monetary amount/currency and optional project/line-item dimensions.
The two APIs are complementary, not interchangeable accounting sources.

Bind optional `projectIds` as an operator allowlist filter (maximum 20).
The caller cannot change this filter or request user/API-key identifier dimensions.
Configure `groupBy` from the operation's narrow allowed set: project/model/batch/service tier for usage, or project/line item for costs.
Grouping is explicit because ungrouped dimensions can be null; a project filter does not itself imply a grouped project ID.
No raw user or API-key identifiers are projected even if unexpected fields arrive upstream.
These projections and filters do not reduce the underlying Admin key's authority outside the restricted service connection.

Input uses inclusive `start_time` and exclusive `end_time` Unix seconds, aligned to UTC midnight and spanning at most 31 days.
The helper fixes `bucket_width=1d` and accepts `limit` 1-31 plus an opaque `page` cursor.
The provider limit counts buckets, not grouped rows.
Each bucket is locally capped at 1,000 grouped results and the response retains native bucket bounds, `has_more` and `next_page`.
A page is not an organization total; request subsequent pages explicitly, with no automatic traversal or replay.
Mismatched project IDs, bucket bounds, oversized pages and missing/repeated continuation cursors fail explicitly.
Missing optional token subtype counts remain missing/null rather than being invented as zero.

Cost `amount.value` is the provider's numeric monetary value in the accompanying lowercase ISO-4217 `amount.currency`, such as `usd`.
It is preserved unchanged, without treating it as Anthropic's cents field or multiplying it by a guessed conversion factor.
Missing amount/currency remains missing/null, and no mixed-currency total is calculated.
Do not sum incompatible currencies or overlapping grouped reports, and do not reconstruct authoritative cost by multiplying token counts by a current price table.
OpenAI API organization costs are not ChatGPT/Codex subscription fees, included subscription credits, Codex account allowance or a remaining credit balance.
This package makes no claim to expose those subscription/accounting surfaces.
HTTP errors and 429 retry hints use the bounded shared reader without automatic retries or raw error-body disclosure.

Sources: [organization completions usage](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions/), [organization costs and monetary fields](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs/), [official Admin key setup and reporting example](https://developers.openai.com/cookbook/examples/completions_usage_api), and [official SDK query serialization and parameters](https://github.com/openai/openai-python/blob/main/src/openai/resources/admin/organization/usage.py).
Synthetic tests in `test/openai-usage.test.ts` verify exact restricted destinations, query dimensions, privacy projections, cursor/binding failures and unchanged mixed-currency values.
No Admin key, live organization, inference call or paid API call was used.
