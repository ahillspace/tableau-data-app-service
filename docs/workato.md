# Workato integration reporting

`workatoProvider` supplies three read-only recipe/job reports through the separate shared `workato` connection.
Create a Workato API client with the minimum read client role and project scopes for the intended recipes, and store its API token through the sealed Bearer credential form.
The Developer API is available only in eligible pricing plans/contracts; token creation and project scope must be configured by an authorized workspace administrator.
Legacy full-access API key/email authentication was removed in 2025 and is not supported by this preset.
No new runtime authentication primitive is required.

The shipped preset uses the US recipe-only API base `https://app.workato.com/api/recipes`.
Select the exact data-center `region` in binding options and update the definition's one API base to match it before use.
Supported documented hosts are US `app.workato.com`, EU `app.eu.workato.com`, JP `app.jp.workato.com`, SG `app.sg.workato.com`, AU `app.au.workato.com`, IL `app.il.workato.com`, CN `app.workatoapp.cn`, KR `app.kr.workato.com`, UK `app.uk.workato.com` and self-service `app.trial.workato.com`.
Every base ends in `/api/recipes`; host selection uses a fixed lookup rather than an arbitrary URL supplied by the app.
A region/definition mismatch fails the existing allowed-host check rather than forwarding the credential elsewhere.
Virtual Private Workato instance routes require private customer documentation and are not inferred here.
Native audiences/methods remain separate controls, and a read API-client role is necessary because the recipe subtree also contains provider mutation routes.

`workato.recipes.list` lists one operator-bound `folderId` without subfolders, with an optional caller running-state filter and page/per_page inputs.
It explicitly sends `exclude_code=true` and projects ID/name, project/folder identity, running state, timestamps, version and native counters.
Code, connection configuration, parameters, webhook URLs, descriptions and author identities are omitted.
Recipes are documented in descending ID order; a full page returns a candidate `nextPage`, which can lead to an empty page because the response has no proven total or end cursor.
Page size is capped at 100 and mismatched folder results fail.

`workato.jobs.list` reads only the caller-selected recipe ID from the operator's `recipeIds` allowlist (up to 20).
It uses the list endpoint, not the job detail endpoint that exposes runtime inputs/outputs.
The provider returns up to 1,000 job rows and supports native `offset_job_id`, `prev` and succeeded/failed/pending status filters.
With `prev=false`, records completed before the offset are selected; `prev=true` selects newer records.
The helper preserves row job IDs for explicit offset selection and does not invent a next-page token or termination signal.
Repeated jobs are grouped by repeat chain, with only the most recent repeat in each chain; this is not a complete immutable history of every attempt.
Only job/recipe identity, lifecycle times, status/error booleans and master-job ID are projected.
Job titles, error text/parts, correlation headers and runtime step payloads are omitted.
No arbitrary date filter is fabricated for an endpoint that does not document one.

`workato.jobs.counts` requests the configured recipe allowlist with repeated `recipe_ids[]` parameters.
Its success/failure aggregates cover the provider's most recent 90 days, not a caller-selected window or a count reconstructed from one jobs page.
Recipes with no jobs in that window are omitted upstream; missing rows are not manufactured as zeros.
The package does not start recipes, run health scans, resume/cancel/repeat jobs, access connections or invoke deployment APIs.
All reads execute once, use the shared bounded JSON/HTTP/429 reader and never retry automatically or expose error bodies.
Provider recipe/job read quotas and plan retention still apply; do not poll merely because a request is read-only.

Sources: [Developer API availability, current authentication and regional hosts](https://docs.workato.com/workato-api), [recipe listing, exclude_code and 90-day job counts](https://docs.workato.com/en/workato-api/recipes), and [job-list metadata, repeat-chain semantics and offset paging](https://docs.workato.com/en/workato-api/jobs).
Synthetic checks in `test/workato.test.ts` cover catalog code exclusion, projected metadata, all documented region mappings, allowlist/identity errors and preset authentication.
No tenant, API client, job payload or live network write was accessed.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
