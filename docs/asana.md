# Asana

The Asana package provides bounded workspace, project, portfolio, task and custom-field reporting plus explicit task and comment writes.
It uses the native REST API at `https://app.asana.com/api/1.0` through the existing credential/routing engine.
Each invocation makes one upstream request, with fixed selected reporting fields and typed response shapes.
No Asana SDK, automatic synchronization, webhook receiver or background pagination loop is installed.

## Personal connections

| Template | Setup |
| --- | --- |
| `asana-pat` | Create a personal access token in Asana and submit it through the service's existing write-only static credential setup. |
| `asana-oauth` | Register an Asana application, set its client ID, seal its client secret and register `{service origin}/v1/oauth/callback` as the redirect URL. |

Both templates default to personal ownership, have empty audiences to fill with intended trusted-site IDs and place native Bearer authorization.
PAT access follows the account that created the token; it is not a separate application permission model.
If shared ownership is selected deliberately, audience members act with the shared connected account's upstream authority.
See [Asana authentication](https://developers.asana.com/docs/authentication) and [personal access tokens](https://developers.asana.com/docs/personal-access-token).

OAuth uses the existing authorization-code engine with S256 PKCE and form-encoded `client_secret_post`.
The endpoints are `https://app.asana.com/-/oauth_authorize` and `https://app.asana.com/-/oauth_token`.
The token mapping reads `access_token`, `refresh_token`, `expires_in` and space-separated returned scopes.
Client secrets and provider tokens remain in service custody; no browser code needs the Asana client secret.
An expired static PAT requires replacement; OAuth uses the existing token refresh path and requires reconnecting after an authorization is revoked or its refresh credential becomes unusable.
See the official [OAuth and PKCE contract](https://developers.asana.com/docs/oauth).

The OAuth template explicitly requests these reporting scopes:

- `users:read` for the connected viewer.
- `workspaces:read` for workspace discovery.
- `projects:read` for project reporting and project custom-field settings.
- `tasks:read` for task reporting.
- `portfolios:read` for portfolio reporting.
- `custom_fields:read` for custom-field definitions.
- `stories:read` for task activity/comments.

Remove unneeded scopes before setup.
Task create/update require `tasks:write`; adding a plain-text comment requires `stories:write`.
Enable those scopes in the Asana application and definition and ask the viewer to authorize the expanded set before executing those operations.
The template does not request `default`, full permissions, delete or administrative scopes.
Scopes restrict endpoint access but do not replace the user's object permissions or Asana product entitlements.
See [OAuth scopes](https://developers.asana.com/docs/oauth-scopes).

## Named reporting workflows

Operators attach selected operations with contract major `1`, enabled state and empty options.
The deployed package exports `asanaProvider`.

| Operation | Input and selected report |
| --- | --- |
| `asana.viewer` | Empty input; connected user's GID, name and email. |
| `asana.workspaces.list` | Pagination; workspace GIDs/names and organization flag when returned. |
| `asana.projects.list` | Required `workspace_gid`, pagination and optional `archived`; selected project identity, dates, completion and custom-field values. |
| `asana.projects.get` | Required `project_gid`; selected project reporting fields. |
| `asana.portfolios.list` | Required `workspace_gid`, pagination; portfolios owned by the connected user (`owner=me`). |
| `asana.portfolios.get` | Required `portfolio_gid`; selected portfolio identity, dates, ownership and custom-field values. |
| `asana.portfolios.items.list` | Required `portfolio_gid`, pagination; item GIDs, names and `resource_type`. |
| `asana.tasks.list` | Required `project_gid`, pagination and optional `completed_since`; selected task status, dates, assignment, project identities and custom-field values. |
| `asana.tasks.get` | Required `task_gid`; selected task fields plus plain-text notes. |
| `asana.custom-fields.get` | Required `custom_field_gid`; definition metadata and enum option GIDs/names/enabled state. |
| `asana.projects.custom-fields.list` | Required `project_gid`, pagination; custom-field settings and selected definition metadata. |
| `asana.tasks.stories.list` | Required `task_gid`, pagination; story GIDs, subtype, text, time and creator identity. |

GIDs remain strings throughout requests and results, including values beyond JavaScript's safe integer range.
The helpers accept explicit GIDs rather than resolving names fuzzily.
Asana tasks can belong to more than one project, so summing project task lists without de-duplicating task GIDs can double count tasks.
Portfolio item types can include projects and nested portfolios; inspect `resource_type` before selecting the next read operation.
The personal portfolio list is not an organization-wide portfolio inventory and does not implement service-account enumeration.
See [project task lists](https://developers.asana.com/reference/gettasksforproject), [portfolio listing](https://developers.asana.com/reference/getportfolios) and [portfolio items](https://developers.asana.com/reference/getitemsforportfolio).

```ts
const result = await service.capability("my-asana", "asana.tasks.list", {
  project_gid: "1234567890123456",
  limit: 25,
});
if (result.outcome === "success") {
  // Use result.data; pass result.next_page.offset into the next call when present.
}
```

Use actual accessible GIDs and a configured definition; the values above are illustrative.
Results use an explicit `outcome` and `httpStatus` around typed native `data`.
Unknown or unexpected native shapes are not treated as a successful empty report.
Unselected extra fields are removed by the output schema; supported optional/nullable fields remain distinguishable from missing fields.
The implementation's fixed `opt_fields` selectors are visible in the source and advertised operation contracts define the returned shapes.

## Pagination and custom fields

Every list sends `limit`, defaulting to 25 with a supported range of 1-100.
Asana's `offset` is an opaque token from the preceding page, not a numeric row offset.
When a returned `next_page` is non-null, pass its `offset` unchanged to the same operation with the same filters.
Offsets can expire as data changes; do not treat them as durable sync checkpoints.
The helper exposes only the continuation offset and never follows returned `path` or `uri` URLs.
A page is not a complete project/workspace snapshot, and changing data can affect later pages.
See [pagination](https://developers.asana.com/docs/pagination).

Task/project/portfolio values and custom-field definitions serve different reporting purposes.
Values can carry `display_value`, text/number values, enum option identity, multi-enum values or date values.
Fetch `asana.custom-fields.get` or project settings when you need schema/type and enum-option metadata; join on the custom-field GID, not its editable name.
The helpers do not create/edit custom-field definitions or infer native types from display text.
Stories include system activity as well as comments; inspect `resource_subtype` rather than counting every story as a user comment.
See [custom fields](https://developers.asana.com/docs/custom-fields-guide) and [task stories](https://developers.asana.com/reference/getstoriesfortask).

## Explicit writes and recovery

| Operation | Input |
| --- | --- |
| `asana.tasks.create` | Required `workspace_gid` and `name`; optional project GIDs and selected task fields. |
| `asana.tasks.update` | Required `task_gid` and nonempty `changes` containing selected task fields. |
| `asana.tasks.comments.create` | Required `task_gid` and nonempty plain-text `text`; creates a story/comment on the task. |

Supported task changes include name, plain-text notes, completion, assignee GID or null, due date/time and a bounded-shape custom-field value map.
Use either `due_on` or `due_at` as a non-null due value, not both.
The named custom-field write map supports string, finite number, null or an array of GIDs; use native routing for other provider-specific value forms.
Project membership is accepted on create only; the update helper does not invent membership changes through the general task endpoint.
Asana enforces workspace consistency, field editability, locked custom fields and user permissions.
Each named write wraps the payload in Asana's native `data` envelope and caps its serialized body at 500000 bytes.
See [task creation](https://developers.asana.com/reference/createtask), [task updates](https://developers.asana.com/reference/updatetask) and [comment creation](https://developers.asana.com/reference/createstoryfortask).

No write is retried automatically.
A lost or unverifiable successful write response returns `outcome: "unknown"`, preserving a confirmed new GID or the requested update GID where available.
Inspect Asana before resubmitting an uncertain task/comment creation; no idempotency key or safe replay guarantee is invented.
A mismatched update identity is not presented as the requested task's verified result.

## Errors, rate limits and native access

HTTP 429 raises `asana-rate-limited` and retains a valid `Retry-After` delay.
Other unsuccessful HTTP statuses produce safe service errors; provider free-form error messages are not echoed.
Invalid JSON, unknown result shapes and bodies above the shared 8 MiB named-response bound fail explicitly or produce the documented unknown write outcome.
The native transport does not retry business requests or follow redirects.
Asana applies token, concurrency and cost-related limits; plan and endpoint rules matter, so a connected token does not imply unlimited throughput.
The helper does not inherit automatic retry behavior from Asana's separate official client libraries.
See [rate limits](https://developers.asana.com/docs/rate-limits).

Use `service.fetch` with the same definition for other REST endpoints, additional `opt_fields` or larger native response contracts.
Native routing preserves Asana's HTTP status and original body rather than adding the named outcome wrapper or schema projection.
It remains constrained to the saved `https://app.asana.com/api/1.0` base.
The package does not call token administration, delete resources or follow a pagination URL to another host.

## Verification

`node --test test/asana.test.ts` passes 28 synthetic tests through the real package registry and validated templates.
Tests cover all 15 routes, fixed fields, native data envelopes, personal Bearer placement, OAuth code/refresh forms, opaque pagination, GID precision, custom fields, safe HTTP/rate errors and uncertain writes without replay.
Typecheck and targeted Biome checks passed for the addition.
Routes and every selected response field were also checked locally against the [official OpenAPI at commit `466e40b476c01ed5e50543a5616bc83d136aba14`](https://github.com/Asana/openapi/blob/466e40b476c01ed5e50543a5616bc83d136aba14/defs/asana_oas.yaml), accounting for Asana's documented compact-versus-expanded response model.
No live user/project data, OAuth credentials, task/comment writes, paid calls or deployment were used.
Live authorization, product entitlement and mutation acceptance remain untested.
