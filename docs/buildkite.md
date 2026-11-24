# Buildkite pipeline reporting

`buildkiteProvider` from `src/extensions/buildkite/operations.ts` uses Buildkite's current REST API v2 at the fixed `https://api.buildkite.com/v2` origin/base.
The `buildkite` template uses a sealed API access token in `Authorization: Bearer`.
No operation starts, retries, cancels, unblocks or changes a build, pipeline, job or artifact.

## Setup and scope

Create a token using [Buildkite's API access-token setup](https://buildkite.com/docs/apis/managing-api-tokens), restrict it to the intended organisation, and grant only the scopes needed by installed reads.
`read_pipelines` serves pipeline metadata, `read_builds` serves builds/jobs, and `read_artifacts` serves artifact metadata.
Do not grant `read_build_logs`, write/delete scopes, agent tokens, secret access or broad predefined scope groups to make these reads work.
Seal the token with standard static credential custody; the token is never caller input or returned data.
Token scopes and the underlying user's team/pipeline permissions both constrain access.
An organisation without an active plan can be unavailable through the API even when the token is otherwise valid.
This package does not implement device OAuth, workload identity federation or RSA/JWT token setup.

Every operation requires fixed operator options `{ "organization": "YOUR_ORG_SLUG", "pipeline": "YOUR_PIPELINE_SLUG" }`.
Only literal path-safe slugs are accepted.
Every resource path contains both fixed slugs; callers select only build numbers and job UUIDs inside that pipeline.
Build numbers are positive integers unique within a pipeline, distinct from platform-wide build UUIDs.
The template's exact API host allowlist remains enforced by the router, and no returned response URL broadens it.
Use separate definitions for separate pipelines when viewers need different reporting boundaries.
The named-operation boundary does not make native API routing more restrictive than its token.

## Reporting operations

| Operation | Fields and route |
| --- | --- |
| `buildkite.pipeline.get` | Name, UUID, slug, visibility, dates and running/scheduled counts |
| `buildkite.builds.list` | One build page with optional branch/state/creation-range filters |
| `buildkite.builds.get` | Build identity, native state, commit/branch, dates and provider job-state counts |
| `buildkite.jobs.list` | Cursor-paged jobs for a build, with optional states/step and retry-attempt selection |
| `buildkite.jobs.get` | One job's identity, state, timings, exit/promised status and retry/parallel metadata |
| `buildkite.artifacts.list` | Page of artifact metadata across a build |
| `buildkite.jobs.artifacts` | Page of artifact metadata for an explicit job |

The official [pipelines](https://buildkite.com/docs/apis/rest-api/pipelines), [builds](https://buildkite.com/docs/apis/rest-api/builds), [jobs](https://buildkite.com/docs/apis/rest-api/jobs) and [artifacts](https://buildkite.com/docs/apis/rest-api/artifacts) references define these routes and schemas.
Build list/get requests explicitly exclude expanded jobs and pipelines; job records come from the separate paged job operation.
Build outputs preserve `failing` and other provider states, and optional `job_state_counts` remain provider counts rather than counts inferred from a page.
Creation bounds use the documented inclusive `created_from` and exclusive `created_to` semantics and must be ordered.
This is not a transactional snapshot or a complete historical state-transition log.

Job lists default to including retried jobs, as documented for the current endpoint.
Set `include_retried_jobs: false` to request only the latest attempt for each step; label dashboard attempt counts accordingly.
The typed job-state filter follows the current list endpoint's accepted states, including `passed` and `failed` API aliases instead of the raw database state `finished`.
With enabled early failure declarations, a `failed` filter can include a still-running job with a hard-failing promised exit status.
The output retains the actual job state plus `promised_exit_status` and its timestamp, rather than pretending the job has already finished.
Null concurrency wait time is not zero; the provider may not have enough information to separate concurrency-group waiting from platform limits.

All results are parsed through explicit projections.
Pipeline repository/remote URLs, webhook URLs, environment, commands, step contents, creator addresses, arbitrary build metadata, agent data and log URLs are omitted.
Artifacts retain UUID/job ID, state, path, filename, MIME type, size and hash when present.
Download/API URLs, uploader identities and artifact bytes are omitted.
Expired/deleted artifact states remain visible as metadata; no download or redirect is attempted.
The package does not parse test reports from artifact contents or enable Buildkite Test Engine embedding with an unspecified result schema.
Test Engine has its own API/product permissions and is outside these Pipelines reporting contracts.

## Two pagination protocols and limits

Build and artifact lists use positive `page`, `per_page` from 1 to 100, and the official Link header to return `pagination.nextPage`.
Job lists use `after`, `per_page` from 1 to 100, and the JSON `items`/`links.next` protocol to return `pagination.nextCursor`.
This distinction follows the current Jobs API; the implementation does not parse job pages as the older bare-array response.
Next links must retain the exact API origin, fixed organisation/pipeline/resource path and unchanged echoed filters.
Credential query keys, foreign hosts, changed filters, duplicate cursor/page parameters, repeated cursors and nonsequential pages fail explicitly.
URLs are validated only to extract page/cursor values; they are never followed as unrestricted transport targets or returned to a Data App.
Continue with the same inputs and definition, using the returned page or opaque cursor.
An empty page with a next token is not completion.
No automatic pagination, total inference, snapshot guarantee or replay is supplied.
All JSON bodies are bounded to 8 MiB.

[REST quotas](https://buildkite.com/docs/apis/rest-api/rate-limits) apply independently to the organisation and authenticated user; defaults can vary by plan.
The package handles 429 before reading a response body and exposes the greatest validated whole-second wait from Retry-After and the documented relative `RateLimit-Reset`/`RateLimit-User-Reset` headers.
These reset values are seconds remaining, not Unix timestamps.
The organisation-wide deep-build-list reset is also recognized if present, although named build lists stay pipeline-scoped.
No provider response body is copied into an error, and permission/missing-resource/expired-resource HTTP statuses remain explicit.

`node --test test/buildkite.test.ts` checks seven discoverable contracts, bearer custody, typed filters, both paging protocols, fixed pipeline routing, privacy projection, artifact metadata, dual rate resets, permission/envelope failures and no replay using synthetic responses.
No live organisation, build trigger, job log, downloaded artifact or real token was used.
