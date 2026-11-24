# GitHub named operations

The GitHub provider package supplies 60 opt-in operations for GitHub.com Data Apps.
Choose `github` for personal tokens, `github-oauth` for viewer sign-in through an OAuth App, or `github-app` for a GitHub App installation.
An operator attaches each named operation to a compatible definition and chooses its audience.
Named operations do not add permissions to that token.

The 54 REST operations select `https://api.github.com`, a fixed REST endpoint and verb, `Accept: application/vnd.github+json`, and `X-GitHub-Api-Version: 2026-03-10`.
Inputs are strict, discoverable schemas with explicit repository identifiers, filters, pagination and mutation fields.
Callers cannot supply tokens, arbitrary hosts, headers, methods or paths.
The service's credential checkout injects the stored credential.

## GitHub App installation

Choose the `github-app` template for a shared installation.
Replace `YOUR_INSTALLATION_ID` in the token endpoint with the numeric installation ID.
Choose the installation whose repository selection and GitHub App permissions match the site's intended access.
In the write-only shared credential form, set the issuer to the GitHub App client ID and supply its RSA private key in PEM format.
GitHub also accepts the App ID as the issuer.
The default exchange requests the installation's granted repositories and permissions.
Attach the named operations needed by the Data App and consider the service's native routing permissions when choosing its site audience.

At checkout, TDAS signs a short-lived RS256 assertion and presents it to the fixed installation token endpoint.
The service then calls GitHub with the returned installation token, caching it until shortly before GitHub's absolute expiry.
TDAS seals the signing key and token, with the same generation, disconnect and cross-replica coordination used for other machine credentials.
GitHub records these API requests as the installation's activity.
[GitHub App JWT claims](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) and [installation access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

## Viewer OAuth

Register a confidential GitHub OAuth App with the service's exact HTTPS `/v1/oauth/callback` redirect URL.
Enter its public client ID, save its client secret through operator setup and select the Tableau site audience.
The template requests `read:user` and uses GitHub's authorization code flow with S256 PKCE.
The service exchanges the code at GitHub and requests a JSON token response.
GitHub accepts space-separated authorization scopes and returns granted scopes as a comma-separated string. [OAuth web flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)

Choose additional OAuth scopes according to the repositories and operations the app needs.
GitHub's classic `repo` scope includes extensive private-repository permissions.
A personal fine-grained token can give narrower repository and operation access when supported.
An ordinary OAuth App token can be revoked by the user or the organization, in which case the user reconnects.
GitHub App installation tokens have a different acquisition protocol. [OAuth App scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)

## Coverage

| Workflow | Operation names after `github.` | Behavior |
| --- | --- | --- |
| Repository portfolio | `repositories.get`, `repositories.list-mine`, `repositories.list-organization`, `repositories.list-user` | Repository metadata and authorized repository inventories. |
| Issue reporting | `issues.list`, `issues.get` | Issue metadata; the list can also contain pull requests identified by their native `pull_request` field. |
| Issue lifecycle | `issues.create`, `issues.update` | Explicit issue title, body, state, labels, assignees and milestone changes. |
| Discussion | `comments.list`, `comments.get`, `comments.create`, `comments.update` | Issue and pull request discussion comments, separate from review comments. |
| Pull request reporting | `pulls.list`, `pulls.get`, `pulls.files`, `pulls.commits` | Pull request metadata, changed files and commits. |
| Review reporting | `reviews.list`, `reviews.get`, `reviews.requested` | Reviews and outstanding reviewer requests. |
| CI reporting | `actions.runs`, `actions.run`, `actions.jobs`, `actions.job`, `actions.workflows`, `checks.list`, `statuses.combined` | Workflow, job, step, check and commit-status observations. |
| Release reporting | `releases.list`, `releases.get`, `releases.latest`, `releases.by-tag` | Release and asset metadata without binary downloads. |
| Planning catalogs | `labels.list`, `milestones.list`, `assignees.list` | Repository planning metadata. |

The four mutation operations create or update one issue or discussion comment per call.
An omitted field stays omitted; explicit empty arrays clear the selected issue labels or assignees, and a null milestone removes the milestone.
GitHub applies repository permissions and its native validation, including restrictions on assigning people or labels.
No named operation executes workflows or commands, changes repository configuration, manages secrets, merges pull requests, approves reviews, or performs security administration.
The existing native GitHub example remains independent of this named-operation package.

## Results and pagination

Each successful operation returns `{ data, pagination }`.
`data` preserves the native JSON object or array, including optional and additive provider fields, except that repository `temp_clone_token` credential properties are removed even from nested repository objects.
For example, `actions.runs` retains `total_count` and `workflow_runs`, while `reviews.list` retains its native review array.
Named responses are capped at 8 MiB.

List inputs accept explicit `page` and `per_page` values, with `per_page` bounded to 1-100.
Defaults remain GitHub's defaults.
When GitHub provides a compatible `Link` relation, `pagination.nextPage` contains only the next positive page number.
No raw continuation URL or credential is returned or followed.
The app calls the same operation again with its filters and `page: result.pagination.nextPage`.
GitHub pages observe live data, so intervening writes can change page membership.
The absence of a next page means no supported continuation was supplied; it does not certify complete historical coverage.
GitHub's endpoint-specific caps still apply, including 3000 changed files, 250 pull request commits, and up to 1000 workflow runs for filtered run searches.

```ts
const result = await service.capability("github", "github.issues.list", {
  owner: "octocat",
  repo: "Hello-World",
  state: "open",
  per_page: 50,
});
```

## Failures and recovery

GitHub authentication, permission, missing-resource, conflict and validation failures become `github-unauthorized`, `github-forbidden`, `github-not-found`, `github-conflict` and `github-validation-failed` errors.
The service does not reflect raw provider error bodies or request credentials in those diagnostics.
GitHub may return 404 for a private resource the token cannot access, so `github-not-found` does not establish that the resource does not exist.
Redirect responses remain errors and are never followed by an operation.

HTTP 429 responses, HTTP 403 responses with rate headers, and documented secondary-rate-limit error messages become `github-rate-limited` with a safe `retryAfterSeconds` hint.
The hint uses a valid `Retry-After` duration first, then the primary reset timestamp when the remaining quota is zero, and otherwise 60 seconds.
An ordinary HTTP 403 remains a permission failure.
The error body's retry hint survives the SDK and the service's HTTP `Retry-After` header.
No request is automatically replayed, including issue and comment writes.
After a transport failure, inspect the shared `upstream` outcome before deciding how to reconcile a possible mutation.

## Sources and verification

Endpoint paths, parameters and response containers were checked against the official GitHub REST documentation for [repositories](https://docs.github.com/en/rest/repos/repos), [issues](https://docs.github.com/en/rest/issues/issues), [comments](https://docs.github.com/en/rest/issues/comments), [pull requests](https://docs.github.com/en/rest/pulls/pulls), [reviews](https://docs.github.com/en/rest/pulls/reviews), [requested reviewers](https://docs.github.com/en/rest/pulls/review-requests), [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs), [jobs](https://docs.github.com/en/rest/actions/workflow-jobs), [checks](https://docs.github.com/en/rest/checks/runs), [releases](https://docs.github.com/en/rest/releases/releases), [labels](https://docs.github.com/en/rest/issues/labels), [milestones](https://docs.github.com/en/rest/issues/milestones), and [assignees](https://docs.github.com/en/rest/issues/assignees).
Protocol behavior follows GitHub's [API version guidance](https://docs.github.com/en/rest/about-the-rest-api/api-versions), [pagination guidance](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api), and [rate-limit guidance](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
CI metadata also follows the [workflow inventory](https://docs.github.com/en/rest/actions/workflows) and [commit status](https://docs.github.com/en/rest/commits/statuses) endpoint contracts.
Automated package tests exercise fixed routing, strict inputs, native shapes, safe pagination, issue/comment payloads, primary and secondary throttling, redacted errors and absence of retries with synthetic responses.
No authenticated provider call or live mutation was used for this implementation.

## Receive change notifications

Create a `github-events` definition, enable service Events, select a Tableau site audience and save the webhook's signing secret in operator setup.
In the GitHub repository, organization or app webhook settings, choose the events the Data App uses, set the payload content type to `application/json`, and use the HTTPS service route `/v1/events/ingest/{definitionId}`.
For an issue or pull-request dashboard, subscribe to the corresponding GitHub event types.
The service verifies the SHA-256 HMAC over the original request bytes, acknowledges delivery, and publishes selected repository, issue, pull-request, release or workflow identifiers to signed-in subscribers.
The provider's event-type header labels the notification.
The content digest identifies identical signed bodies.
GitHub's signature includes the body and carries no trusted event age.
Use notifications to refresh authoritative rows with the connected GitHub definition.
The live event stream can miss deliveries during disconnection. [Webhook delivery validation](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) [Event payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)

## Expanded engineering reporting

The GitHub package now has 54 named operations, including 21 additional read operations for CI attempts, artifact inventories, deployment history, check suites and commit comparisons.
They use the existing exact GitHub.com origin, sealed credentials, `2026-03-10` version header, JSON media type and error/rate-limit handling.
No workflow dispatch, rerun/cancel, deployment creation, environment mutation, binary download, log retrieval or secret administration is added.
The existing four issue/comment mutation operations and original native response contracts remain unchanged.

| Added operation names after `github.` | Reporting use |
| --- | --- |
| `actions.workflow`, `actions.workflow-runs` | Workflow file identity/state and that workflow's filtered run history, including run number, attempt, branch/SHA, trigger and conclusions. |
| `actions.run-attempt`, `actions.attempt-jobs` | A specific attempt and its jobs/ordered step conclusions, distinct from the latest attempt. |
| `actions.artifacts`, `actions.run-artifacts`, `actions.artifact` | Repository/run artifact identity, bytes, digest, expiry and originating-run joins. |
| `releases.assets` | Separately page release asset names, types, byte sizes, digests and download counts. |
| `deployments.list`, `deployments.get` | Deployment identity, ref/SHA, task and environment observations. |
| `deployments.statuses`, `deployments.status` | Timestamped deployment status history and one status observation. |
| `environments.list`, `environments.get` | Environment names/timestamps and bounded protection-policy summaries. |
| `checks.suites`, `checks.suite`, `checks.suite-runs` | Suite/app/pull-request joins and check run status/conclusion/timing/annotation counts. |
| `statuses.list` | Every returned commit-status update, including repeated contexts, rather than only the latest combined status. |
| `commits.list`, `commits.get`, `commits.compare` | Commit lineage/messages, file-change counts, and explicit base/head comparisons. |

Workflow IDs accept a positive numeric ID or a single workflow file name such as `ci.yml`; file names and environment names are URL encoded rather than interpreted as paths.
Environment names can contain `/` and are encoded as one path segment.
Run history supports the documented actor/branch/event/status/date/check-suite/SHA filters.
Run-attempt inputs require the exact positive attempt number, and attempt jobs avoid accidentally combining retries when computing CI success or duration metrics.
Job summaries retain runner labels/identity and ordered step metadata without requesting job logs or runner credentials.
Artifact byte sizes, expiry flags/timestamps and digests are native provider metadata; expired artifacts remain useful reporting rows and do not imply download availability.
Release asset metadata is a separate inventory from workflow artifacts and does not claim to be a Software Bill of Materials or a security verdict.

These new reporting results still use `{ data, pagination }`, but `data` is explicitly projected rather than preserving every additive native field.
The selected projections omit artifact/release download links, external log/target/environment URLs, deployment `payload`, commit file patches/raw content links, commit signature payloads and commit author email addresses.
Environment summaries omit reviewer identities and never query environment secrets or variables.
Check run summaries omit annotation bodies and verbose output text; the native check-count and conclusion are reporting observations rather than proof that a commit is safe to deploy.
Commit messages, workflow/job names and deployment descriptions remain business text from the authorized repository.
The original operation projections continue to follow the earlier native-result contract, including recursive removal of `temp_clone_token`.
Malformed JSON shapes now fail before returning a result, using the existing `provider-invalid-response` error instead of exposing validation details.

All added list operations use explicit caller page/per-page inputs and extract only a compatible, strictly advancing `Link` next-page number.
Duplicate or nonadvancing `page` parameters are ignored as unsupported continuation; no provider URL is followed or returned.
Keep the original filters when advancing pages and join by stable run/job/artifact/deployment/check/commit identities.
No total count, short page or absence of a supported continuation certifies complete historical coverage.
Workflow-run searches using the documented filters still cap at 1000 results; divide time windows and reconcile by run identity when the Data App needs a longer history.
GitHub retains previous deployment statuses for 90 days, while the current deployment status is not subject to that previous-status retention rule.
Do not treat the status history as an immutable audit log or infer that a missing old status never existed.

`commits.compare` requires separate `base` and `head` refs and always sends `page` and `per_page` (default 1 and 100), avoiding the unpaged comparison's 250-commit default cap.
Cross-fork forms such as `head: "contributor:feature/report"` remain encoded values.
A comparison returns chronological commits and native ahead/behind/total counts; the last commit on one page may not be the final commit in the comparison.
Changed files are available only on comparison page one and are capped by GitHub at 300 for the entire comparison.
An omitted later-page `files` field stays omitted and is not replaced by an invented empty list.
`commits.get` pages the file list while repeating static commit metadata, with GitHub's 3000-file maximum still applying.
Neither operation requests diff/patch media, source files or executable code.

Fine-grained token permissions remain endpoint specific: Actions read for workflows/jobs/artifacts and environment inventory, Deployments read for deployment records/statuses, Checks read for suites/runs, Commit statuses read for status history, and Contents read for commits/release assets.
Both listing and getting an environment use Actions read according to the current endpoint reference.
Classic OAuth/PAT access to private repositories commonly needs the broad `repo` scope; choose narrower fine-grained permissions when available instead of assuming the package grants them.
Environment availability and protection features depend on repository visibility and GitHub plan, and a valid token does not bypass those product limits.
A forbidden response stays distinct from primary/secondary rate limiting, and a 404 may still conceal an inaccessible private resource.
No operation retries a request or widens repository permissions.

The new endpoint paths/arguments and response projections were checked against the current official [GitHub OpenAPI description](https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json), including successful offline execution against all 21 official response examples.
Behavioral tests exercise each added ID through synthetic upstream requests/results, including filenames, cross-fork refs, attempt jobs/steps, nullable conclusions, artifact digests/expiry, release-asset paging, deployment payload removal, policy projections, suite/status joins, comparison file limits, malformed results and rate/permission failures.
Documentation sources: [workflow runs and attempts](https://docs.github.com/en/rest/actions/workflow-runs), [workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs), [workflow identity](https://docs.github.com/en/rest/actions/workflows), [artifacts](https://docs.github.com/en/rest/actions/artifacts), [release assets](https://docs.github.com/en/rest/releases/assets), [deployments](https://docs.github.com/en/rest/deployments/deployments), [status retention](https://docs.github.com/en/rest/deployments/statuses), [environments and plan limits](https://docs.github.com/en/rest/deployments/environments), [check suites](https://docs.github.com/en/rest/checks/suites), [check runs](https://docs.github.com/en/rest/checks/runs), [commit statuses](https://docs.github.com/en/rest/commits/statuses), and [commit/compare pagination](https://docs.github.com/en/rest/commits/commits).
No authenticated provider call, workflow execution, environment change or repository mutation was used to verify this expansion.


## Projects v2 and Discussions GraphQL reports

Six additional read operations use authenticated `POST https://api.github.com/graphql`, separately from REST routing and REST version headers.
Anonymous GraphQL and GitHub Enterprise Server are not supported by these named operations.
Existing REST operations and permissions remain unchanged.

Bind `github.projects-v2.get`, `github.projects-v2.fields`, and `github.projects-v2.items` with operator options `{ "owner": "example-org", "ownerType": "organization", "projectNumber": 7, "fieldNames": ["Status", "Iteration"] }`.
Use `ownerType: "user"` for an approved user-owned project.
Callers cannot change that project binding.
Fields return one connection page, including single-select options and iteration configuration.
Items return at most 50 rows per call, identities for issues, pull requests or draft issues, and up to 20 explicitly selected field names.
Null content remains unavailable rather than disappearing from the report.
Text, number, date, single-select and iteration values are projected; other value types retain their type identity only.
GitHub resolves `fieldValueByName` by name, so operators must review duplicate or renamed fields.
Iteration/options arrays are not independently paginated and are locally capped at 1,000 entries.
No issue bodies, draft bodies, authors or nested repository connections are expanded.

Bind `github.discussions.categories`, `github.discussions.list`, and `github.discussions.get` with `{ "owner": "example-org", "repository": "example-repo" }`.
List operations accept `first` (1-100) and opaque `after`; discussion lists optionally filter `categoryId` and `answered` and order by most recently updated.
The detail operation accepts a discussion number.
Results include category, status, timestamps and comment counts, without comment bodies or author identities.
Each connection returns its own `pageInfo`; callers explicitly request subsequent pages.
There is no automatic traversal, cross-connection completeness claim or snapshot consistency guarantee.

Use a classic PAT with `read:project` for project reads, or a GitHub App installation granted organization Projects read access where GitHub supports that owner and installation.
Issue and pull request content additionally depends on repository selection and the corresponding read permissions; project access alone does not grant private content access.
Do not assume an organization installation can read arbitrary user-owned projects.
Discussions require repository Discussions read access for an App, or `repo` for private repositories / `public_repo` for public repositories with classic PAT or OAuth authorization.
The stock OAuth template's `read:user` consent is insufficient for these reports; configure and obtain the required consent before attaching them.
Fine-grained token availability and owner/resource selection must be checked against GitHub's current token permissions rather than inferred from a successful REST request.
TDAS acquires no additional tokens or permissions through these operations.

GraphQL HTTP 200 can contain failures: `outcome` is `partial` when usable requested root data accompanies errors, `error` when errors leave no usable root, and `unavailable` for an explicitly null requested root without errors.
Safe error types are retained while upstream messages and paths are omitted.
HTTP 400 GraphQL error envelopes remain distinguishable through `httpStatus`; HTTP 429 uses the shared bounded HTTP failure and retry hint without replaying a request.
Malformed envelopes, mismatched project numbers and oversized connection pages fail explicitly.

Sources: [GitHub Projects API authentication and queries](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects), [Discussions GraphQL guide](https://docs.github.com/en/graphql/guides/using-the-graphql-api-for-discussions), and the [official public GraphQL schema](https://docs.github.com/public/fpt/schema.docs.graphql).
Executable synthetic coverage is in `test/github-graphql.test.ts`, alongside the unchanged REST contract suites.
All six query documents were validated against the downloaded official schema using GraphQL validation, for both organization and user project query roots.
No live GitHub tenant or token was used.
The existing Actions artifact, deployment/status, environment and check suite/run reporting already covers the requested follow-on areas, so this change adds no duplicate REST operations.
