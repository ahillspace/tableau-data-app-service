# GitLab.com engineering data workflows

The GitLab package supplies twenty-two opt-in operations using the supported REST API v4 at `https://gitlab.com/api/v4`.
It covers project inventories, issues, merge requests, existing CI execution metadata, commits, releases and explicit issue discussion writes.
It does not dispatch pipelines, play or retry jobs, merge branches, run commands or manage credentials.

## Connect a scoped token

Create a personal, project or group access token whose resource boundary and role match the intended app.
Use `read_api` for the read-only REST operations; `read_repository` alone is not a general CRM-style API read grant.
Explicit issue and note writes need a token authorized with `api` and the appropriate project permissions.
The package never changes scopes or falls back to a different credential.
GitLab documents these boundaries in its [access-token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) and [REST authentication](https://docs.gitlab.com/api/rest/authentication/) references.

Create a definition from the `gitlab` template, select its audience and attach the named operations the app needs.
The template defaults to personal ownership; operators may select shared ownership for an internally controlled project or group integration.
Connect the token through TDAS's write-only credential flow.
TDAS seals it and injects the supported bearer header, so the Data App never receives the stored token.
The static definition's `scopes` do not acquire or alter token scopes.
Token expiration, rotation and revocation remain GitLab account-management actions.
Job tokens and runner credentials are not accepted as named-operation inputs or returned as reporting fields.

## Operations

| Workflow | Operation names after `gitlab.` |
| --- | --- |
| Project inventory | `projects.list`, `projects.get` |
| Issues | `issues.list`, `issues.get`, `issues.create`, `issues.update` |
| Issue discussion | `notes.list`, `notes.create`, `notes.update` |
| Merge request reporting | `merge-requests.list`, `merge-requests.get`, `merge-requests.commits`, `merge-requests.pipelines` |
| Pipeline reporting | `pipelines.list`, `pipelines.get`, `pipelines.jobs` |
| Job reporting | `jobs.list`, `jobs.get` |
| Commit reporting | `commits.list`, `commits.get` |
| Release reporting | `releases.list`, `releases.get` |

Every operation returns `{ data, pagination }`.
`data` is the projected provider object or array, and `pagination.nextPage` is present when a supported continuation is supplied.
Results retain useful identities, states, titles, timing, labels, authors and relationships while removing unlisted fields.
Project remotes, import URLs, web URLs, release assets, artifacts, traces, job tokens and runner secrets are omitted.
Nested user, pipeline, runner and commit objects also use explicit projections.
Human-authored description and note bodies remain business content; the package does not scan those texts for information an author chose to include.

## IDs, reads and pagination

Use `project_id` as a numeric string, and retain the provider's global project ID when a project is renamed or transferred.
Issue and merge-request paths use project-local `issue_iid` and `merge_request_iid`, not the global `id` of those records.
Pipeline, job and note inputs use their global numeric IDs.
`commits.get` takes a SHA rather than a mutable branch alias, while `commits.list` accepts a selected `ref_name`.
Release tags are encoded into one path segment.

```ts
const page = await service.capability("gitlab", "gitlab.issues.list", {
  project_id: "123",
  state: "opened",
  labels: "bug,customer-reported",
  per_page: 50,
});
```

List inputs use explicit offset pagination with `page` and `per_page`, bounded to 1-100 rows per page.
The adapter reads the documented `X-Next-Page` header, or a compatible `Link` next-page relation when that header is unavailable.
It returns only a validated increasing page number, never a raw continuation URL, and does not follow the link itself.
Call the same operation with the same filters and `page: result.pagination.nextPage` to continue.
Missing pagination metadata does not certify complete historical coverage, because GitLab.com can omit some pagination headers.
Read the [REST pagination contract](https://docs.gitlab.com/api/rest/) for endpoint-specific limits.

The project list supports offset pagination for up to 50000 projects; GitLab requires keyset pagination beyond that boundary.
This package does not invent an offset continuation for a keyset cursor or claim to enumerate larger inventories completely.
Use an appropriately constrained inventory or the native keyset interface for that case.
Live reads are not snapshots, so concurrent project or issue changes can affect page membership.

## Issues and the Work Items transition

The stable [Issues REST API](https://docs.gitlab.com/api/issues/) remains supported and documents `issue`, `incident`, `test_case` and `task` issue types.
The package exposes those supported REST records and filters without calling them a complete Work Items interface.
Full Work Item widgets use GitLab's GraphQL interface; the [current query reference](https://docs.gitlab.com/api/graphql/reference/queries/#workitem) still marks `workItem` as an experiment when this package was implemented.
No `/api/v4/work_items` endpoint is invented, and no experimental GraphQL contract is silently installed as a stable operation.
The [epic migration guide](https://docs.gitlab.com/api/graphql/epic_work_items_api_migration_guide/) identifies the deprecated epic REST and GraphQL interfaces and the replacement Work Item model.
Deprecated epic endpoints are excluded from this package.

Merge-request reporting uses `detailed_merge_status` and `merge_user`.
It omits the deprecated `merge_status` and `merged_by` fields, following GitLab's [REST deprecations](https://docs.gitlab.com/api/rest/deprecations/).
The package targets supported v4 endpoints rather than assuming an unannounced API v5 migration.

## Explicit issue and discussion writes

```ts
await service.capability("gitlab", "gitlab.issues.update", {
  project_id: "123",
  issue_iid: 7,
  state_event: "close",
  labels: "reviewed",
});
```

Issue creation uses POST, and issue updates use the documented PUT endpoint with only explicitly supplied fields.
Omitted fields stay omitted; explicit empty labels or assignee arrays retain GitLab's clearing semantics.
At least one field is required for an issue update.
Notes are limited to issue discussion; merge-request notes and approval or merge mutations are not provided.
Mutation text rejects standalone GitLab quick-action command lines so a note or description cannot silently invoke command-style actions through this package.
The provider still enforces project permissions, field restrictions, issue features and account tiers.
The operation returns the confirmed projected record rather than inventing an optimistic local outcome.

## Errors and verification

HTTP errors produce `gitlab-http-error` without reflecting raw provider diagnostics.
HTTP 429 produces `gitlab-rate-limited`, with a validated integer `retryAfterSeconds` hint when supplied.
Malformed, unexpected and oversized JSON responses produce `gitlab-invalid-response` or `gitlab-response-too-large`.
Named responses are capped at 8 MiB.
Neither reads nor writes are automatically retried, and the shared `upstream` outcome does not establish that repeating a mutation is safe.
Reconcile an uncertain create outcome before submitting another create.

The implementation follows official [project](https://docs.gitlab.com/api/projects/), [merge request](https://docs.gitlab.com/api/merge_requests/), [pipeline](https://docs.gitlab.com/api/pipelines/), [job](https://docs.gitlab.com/api/jobs/), [commit](https://docs.gitlab.com/api/commits/), [release](https://docs.gitlab.com/api/releases/), and [note](https://docs.gitlab.com/api/notes/) endpoint references.
Focused tests verify template and package installation, fixed paths and verbs, stable ID distinctions, projections that remove nested secrets and remotes, safe pagination, issue/note mutation payloads, current merge fields and safe failures without replay.
No live GitLab account, credential, authenticated call, pipeline dispatch or remote mutation was used for verification.
