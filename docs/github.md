# GitHub named operations

The GitHub provider package supplies 33 opt-in operations for GitHub.com Data Apps.
Use the `github` personal token template or the `github-oauth` template for viewer sign-in through a GitHub OAuth App.
An operator must explicitly attach each named operation to a compatible definition, and the viewer must connect an authorized token.
Named operations do not add permissions to that token.

Every request selects `https://api.github.com`, a fixed REST endpoint and verb, `Accept: application/vnd.github+json`, and `X-GitHub-Api-Version: 2026-03-10`.
Inputs are strict, discoverable schemas with explicit repository identifiers, filters, pagination and mutation fields.
Callers cannot supply tokens, arbitrary hosts, headers, methods or paths.
The service's credential checkout injects the stored credential.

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
