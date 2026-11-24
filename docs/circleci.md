# CircleCI Cloud pipeline reporting

`circleciProvider` from `src/extensions/circleci/operations.ts` uses the current Cloud API v3 at `https://circleci.com/api/v3`.
The `circleci` template stores a personal API token with standard Bearer placement.
The official [v3 guide](https://circleci.com/docs/guides/toolkit/api-v3-developers-guide/) identifies v3 as the current API for new Cloud development; v2 remains supported for legacy integrations and Server.
This package does not silently fall back to v2 or claim CircleCI Server compatibility.

## Setup and fixed project

Create a CircleCI personal API token using an identity with access only to the intended projects and seal it using the normal static-token credential setup.
The token is sent as `Authorization: Bearer`, not `Circle-Token` or a query credential.
Personal token expiry can be no more than one year from creation; rotate before expiry.
The package does not request broader roles, exchange OAuth grants, or treat a personal token as independently read-only.
Native routing retains the capabilities of the underlying token.

Every installed operation requires operator options `{ "projectId": "YOUR_PROJECT_UUID" }`.
Use the project UUID from CircleCI setup, not a repository slug or a viewer-supplied project selector.
The definition allowlist must contain only the fixed API v3 base.
The API supports organisation/project discovery, but this reporting package intentionally binds one chosen project instead of exposing a cross-organisation inventory to every viewer.
No definition's project is selected from the first available row.

## Operations and projections

| Operation | Data |
| --- | --- |
| `circleci.project.get` | Configured project identity and organisation ID |
| `circleci.pipelines.list` | Pipeline definition IDs for the configured project |
| `circleci.pipelines.get` | Pipeline definition name and selected config/checkout metadata |
| `circleci.runs.list` | Paged execution runs, current outcome, phase and timestamps |
| `circleci.runs.get` | Selected run metadata and safe project/pipeline/commit references |
| `circleci.workflows.list` | Paged workflows for an explicitly selected run |
| `circleci.workflows.get` | Workflow phase, outcomes, rerun metadata and dates |
| `circleci.jobs.list` | Jobs for an explicitly selected workflow |
| `circleci.jobs.get` | Job phase, outcome, executor and queue/start/end dates |
| `circleci.jobs.artifacts` | Artifact path and parallel execution index only |

The [current machine-readable v3 reference](https://circleci.com/fullopenapi.json), version `3.0`, defines the resource shapes and per-operation limits.
V3 pipelines are definitions; runs are executions, so a pipeline definition ID is not a build/run ID.
The package preserves v3 `data`, `attributes` and selected `references` rather than presenting v2 envelopes.
Run and workflow `current_outcome` can change on reruns and must not be treated as immutable final outcomes.
Counts in optional embedded workflow summaries are provider-supplied counts, not a count invented from the page length.
Full workflow records come from the explicit paged workflow operation.

Global run/workflow/job lookups validate the returned project reference before exposing data.
Child collection operations verify their parent belongs to the configured project before making the child request, including when a collection could otherwise be empty.
Cross-project references fail with `circleci-project-mismatch`.
Parent verification adds one read to workflow listing, job listing and artifact listing.
Resources can change or be deleted between reads; permission and missing-resource failures remain explicit.

Only allowlisted fields survive output parsing.
Error/warning text, trigger/config values, commands, parallel step contents, users, context data, repository URLs and artifact URLs are omitted.
Artifact output supplies no authenticated or preauthenticated download authority and does not fetch bytes.
No logs, stdout/stderr, environment variables, contexts, keys, trigger, rerun, cancel, approval or other mutation endpoint is exposed.
The current v3 OpenAPI describes job `/tests`, `/test-atoms` and `/testsuite-metadata` GET responses as 204 with no JSON schema.
These endpoints are omitted from typed test-result reporting rather than inventing a result shape or treating no content as a zero-test metric.

## Pagination, rates and verification

Run and workflow pages accept `limit` from 1 to 20 and the provider's opaque `page.next` as `cursor`.
Cursors are transmitted unchanged as `page[cursor]`, never parsed as URLs.
Keep the same operation, parent, filters and connection when continuing.
An explicit null `nextCursor` signals completion; missing paging metadata or a repeated identical cursor fails closed.
Pipeline/job/artifact collections have no paging parameters in the verified v3 operations, so the package does not invent page controls or totals.
All JSON responses are bounded to 8 MiB, and there is no automatic pagination or replay.

V3 quotas are per route and not published as a fixed universal rate.
HTTP 429 preserves safe whole-second Retry-After, while HTTP permission/missing-resource/deprecated-route failures preserve upstream status without arbitrary diagnostics.
The package does not claim ETag caching or automatic retry/backoff.
Use the provider's RateLimit headers through a native read when building operator-level quota diagnostics.

`node --test test/circleci.test.ts` checks ten discoverable contracts, wire filters/cursors, project ancestry, projected reporting fields, download/config redaction, incomplete paging and permission/throttle behavior using synthetic responses.
No real token, live project, job log, downloaded artifact or build trigger was used.
