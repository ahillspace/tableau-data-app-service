# Linear

The Linear package provides focused GraphQL workflows for identity, teams, projects, issues, workflow states, cycles and issue collaboration.
The same connection also exposes native GraphQL for queries and mutations beyond these helpers.
All requests use the trusted API origin `https://api.linear.app` and `POST /graphql`.
No Linear SDK, MCP proxy or additional authentication engine is required.
See Linear's [GraphQL introduction](https://linear.app/developers/graphql).

## Connect

| Template | Placement and ownership | Setup |
| --- | --- | --- |
| `linear-api-key` | Personal static credential; `Authorization: <key>` without `Bearer`. | Acquire a personal API key in Linear, choose its permissions and any team restrictions, then submit it through the service's existing write-only credential setup. |
| `linear-oauth` | Personal authorization code with S256 PKCE; `Authorization: Bearer <access token>`. | Create a Linear OAuth app, set its client ID in the definition and register `{service origin}/v1/oauth/callback` in Linear. |

Both templates are opt-in and have empty audiences; supply the intended trusted site IDs before creating them.
The API key and OAuth token are different credential types with different native header placement.
A Data App never needs to receive either credential back from the service.
Shared ownership can be selected deliberately when an operator-owned integration is appropriate, but it gives audience members the shared account's upstream access.

The OAuth template requests `read` by default.
Add `issues:create` to create/update issues, `comments:create` to create comments, or `write` when broader mutation access is intended, then reconnect to obtain the new authorization.
Linear permissions and team access still apply.
It uses `https://linear.app/oauth/authorize`, `https://api.linear.app/oauth/token`, comma-separated authorization scopes, and space-separated returned scopes.
Linear documents public PKCE code exchange and refresh using `client_id` without requiring a client secret; the template selects the existing `none` client-authentication mode with a client ID.
Access and replacement refresh tokens use the existing sealed token storage and rotating refresh path.
Refresh-token expiration or revocation requires reconnecting; this template does not implement Linear's optional app actor or client-credentials mode.
See Linear's [OAuth and PKCE contract](https://linear.app/developers/oauth-2-0-authentication).

## Named workflows

Attach selected operations with contract major `1`, enabled state and empty options through the definition's ordinary operation bindings.
Call them with the browser service SDK:

```ts
const page = await service.capability("my-linear", "linear.issues.list", {
  teamId: "the-team-id",
  first: 25,
});
if (page.outcome === "success") {
  // Inspect page.data.issues.nodes and page.data.issues.pageInfo.
}
```

`my-linear` and the IDs below are illustrative values; use IDs returned from your actual connected account.
No selector is fuzzy and the helpers do not resolve human names to IDs.

| Operation | Input and selected behavior |
| --- | --- |
| `linear.viewer` | Empty input; reads viewer ID, name and email. |
| `linear.teams.list` | `first`, optional `after`; reads IDs, team keys and names. |
| `linear.projects.list` | Same paging; reads IDs, names, URLs and update times. |
| `linear.issues.list` | Same paging and optional `teamId`; reads issue IDs, identifiers, titles, URLs, update times and state identity/name. |
| `linear.states.list` | Required `teamId`, same paging; reads workflow state IDs, names, types and positions. |
| `linear.cycles.list` | Required `teamId`, same paging; reads cycle IDs, names, numbers and start/end times. |
| `linear.issues.create` | `input` with required `teamId` and `title`; optional description, state, assignee, project, cycle and priority. |
| `linear.issues.update` | Required issue `id` and nonempty `input` containing supported changes. |
| `linear.comments.create` | `input` with required `issueId` and Markdown `body`. |

Every list returns one page, defaulting to 25 nodes and allowing 1-100 nodes per request.
Use `pageInfo.hasNextPage` and pass `pageInfo.endCursor` as `after` to fetch the next page explicitly.
The issue team filter is a GraphQL input variable and is omitted entirely when not supplied.
State and cycle reads require a team ID to keep their context explicit.
The mutation helpers support a focused subset of Linear's input fields, including priority 0-4.
Update permits null for description, assignee, project and cycle to express clearing a value; it does not invent null semantics for required identity fields.
Strings, page sizes and supported input fields have local named-operation bounds; use native GraphQL when you need the provider's broader contract.
Linear's [pagination guide](https://linear.app/developers/pagination) explains cursor behavior.
The selected documents were checked against the [official SDK GraphQL schema at commit `2ca00918e3ae699a0aa1a6b07330b433397cd201`](https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql).

## Errors, partial results and mutations

A named result has `outcome`, `httpStatus`, `data` and `errors`.
HTTP 200 alone does not mean the GraphQL operation succeeded.
GraphQL errors without data return `outcome: "error"`; data accompanied by errors returns `outcome: "partial"`.
The confirmed data is retained so the caller can inspect affected fields and known identities.
A mutation payload with `success: false` is also an explicit error outcome.
A successful transport response never causes an automatic retry or a second mutation.
An interrupted mutation can have an unknown remote outcome; inspect Linear before submitting again.

Errors returned by the helpers contain a generic message, the GraphQL field path when provided, and an allowlisted code when recognized.
Provider messages and arbitrary extension details are not reflected into these named error results.
HTTP 400 GraphQL error envelopes retain `httpStatus: 400`, including `RATELIMITED` when supplied.
HTTP 429 raises `linear-rate-limited` with a valid `retryAfterSeconds` hint from `Retry-After`.
Other unsuccessful HTTP statuses, malformed JSON, invalid GraphQL envelopes and bodies over 8 MiB raise bounded service errors.
Neither the helper nor shared transport retries requests or follows redirects.
Linear applies request, endpoint and query complexity limits; permission to call the API is not an unlimited access entitlement.
See Linear's [GraphQL error guidance](https://linear.app/developers/graphql) and [rate-limit contract](https://linear.app/developers/rate-limiting).

## Native GraphQL

Use the native service SDK path for other fields, filters and mutations:

```ts
const response = await service.fetch("my-linear", "/graphql", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    query: "query Viewer { viewer { id name } }",
    variables: {},
  }),
});
const envelope = await response.json();
// Check response.status and envelope.errors before using envelope.data.
```

Native routing preserves Linear's HTTP status and response envelope; it does not add the helper's outcome wrapper or error sanitization.
The API origin is constrained by the definition, and credentials are placed by the service.
The named operations neither implement webhook receivers nor turn polling into a durable synchronization service.

## Verification

`node --test test/linear.test.ts` exercises the real package registry and validated template definitions with synthetic upstream responses.
Coverage includes the package operation request documents, variables, explicit paging, API-key versus OAuth credential placement, public PKCE code/refresh request configuration, rotating token mappings, pure errors, partial results, mutation refusal, HTTP 400 rate errors, HTTP 429 and input boundaries.
The tests send no requests to Linear.
All nine GraphQL documents were additionally parsed and validated locally against the pinned official schema using the reference `graphql` validator outside the repository.
That schema check establishes document compatibility at the recorded revision; it does not prove live entitlements, permissions, private team access or mutation acceptance.
No provider credentials, private workspace actions, deployments or paid calls were used.

## Receive workspace changes

Use the `linear-events` template for data-change notifications.
Enable service Events, select the Tableau site audience and save the Linear signing secret with the receiving definition.
In the Linear workspace or OAuth app settings, select the intended teams and event categories and set the HTTPS callback to `/v1/events/ingest/{definitionId}`.
The receiver checks Linear's hex SHA-256 signature over the original bytes and the signed `webhookTimestamp` in milliseconds within 60 seconds of the service clock.
An open Data App can subscribe to this definition using `service.events.subscribe` and use its connected Linear definition to reload the affected issue, project or cycle.
The event carries the signed entity type, organization ID, action and selected relationship IDs.
Linear's delivery header supplies the delivery ID.
Descriptions, actor emails and previous field values stay out of the shipped projection.
On reconnect, reconcile from the source to recover missed updates. [Linear webhooks](https://linear.app/developers/webhooks)

## Extended issue and project reporting reads

Twelve additional reads deepen the existing package without changing its credentials, OAuth flow or native GraphQL endpoint.
They live in `src/extensions/linear/resources.ts` and share the existing GraphQL envelope/error implementation through `src/extensions/linear/graphql.ts`.
The original operation IDs and public package export remain available.
No new mutation is introduced by this section.

| Operation | Typed selector | Selected reporting data |
| --- | --- | --- |
| `linear.issues.get` | `id` | Issue identity/status/dates, priority/estimate and compact project/milestone/cycle/team/assignee relationships. |
| `linear.issues.history` | Issue `id`, cursor page | Recorded activity before/after IDs/values, label deltas and description/archive/trash indicators. |
| `linear.comments.list` | Issue `id`, cursor page | Markdown comments, times, compact user and parent ID. |
| `linear.comments.replies` | Comment `id`, cursor page | One page of thread children without recursive expansion. |
| `linear.labels.list` | Optional `teamId`, archive flag, cursor page | Issue-label metadata and compact parent/team. |
| `linear.issues.labels` | Issue `id`, cursor page | Current issue-label membership. |
| `linear.states.get` | State `id` | Workflow state metadata, position/type and team. |
| `linear.projects.get` | Project `id` | Project status, dates, description and native progress. |
| `linear.projects.milestones` | Project `id`, cursor page | Milestone status, target date, ordering and progress. |
| `linear.projects.issues` | Project `id`, cursor page | Project issue reporting fields and compact milestone relationship. |
| `linear.cycles.get` | Cycle `id` | Cycle dates/state/progress and native count/scope history arrays. |
| `linear.cycles.issues` | Cycle `id`, cursor page | Cycle issue reporting fields, priority and estimate. |

Existing `linear.states.list`, `linear.cycles.list` and `linear.projects.list` remain the discovery paths for these direct/nested reads.
For example, use a known issue ID with `{ "id": "issue-id", "first": 25 }` for `linear.issues.history`, then pass that nested connection's `pageInfo.endCursor` as `after` while `hasNextPage` is true.
The same pattern applies independently to comments, replies, memberships, milestones and project/cycle issues.
Each call fetches one nested connection, with first 1-100 (default 25), rather than expanding several unbounded nested lists in one request.
Do not use the outer entity's ID or a different connection's cursor to continue a page.
No helper follows a URL, fetches the next page automatically or claims full coverage from one page.

The [GraphQL guide](https://linear.app/developers/graphql), [pagination guide](https://linear.app/developers/pagination), [filtering guide](https://linear.app/developers/filtering), and [official SDK fetching guide](https://linear.app/developers/sdk-fetching-and-modifying-data) establish the endpoint, variables and connection semantics.
All 21 package GraphQL documents, including the twelve new documents, were validated locally against Linear's [published SDK schema at commit 2ca00918e3ae699a0aa1a6b07330b433397cd201](https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql).
That was the current official master commit checked during implementation; it is recorded rather than implying that the provider schema is permanently frozen.
No private workspace introspection or authenticated request was used for schema validation.

History is recorded issue activity, not a full immutable audit trail or complete text revision store.
Nullable before/after properties can mean no change, no prior value or a related record that is deleted or inaccessible.
The selected ID fields preserve recorded state/assignee/project/cycle/team identifiers when a related resolver is null.
`addedLabelIds` and `removedLabelIds` are changes from that history entry, not the current complete label set; use the separate membership page for current labels.
`updatedDescription` reports an edit indicator and does not return prior description text.
History title/actor names and comment/project text can contain sensitive organization data and are explicitly requested by these workflows.
Compact users omit email addresses, and history does not recursively fetch all related resources or revisions.

The label helper's optional team filter maps to `IssueLabelFilter.team.id.eq` through GraphQL variables.
A team-only filter excludes workspace-only labels; omit it when the report needs labels across the token's visible workspace.
`includeArchived` is explicit for label discovery and defaults false.
Private team/project access, archived resources and organization permissions remain provider-controlled; an absent relationship or empty page is not proof that a resource does not exist.
The label membership, history and comment calls do not implicitly widen the token's authority.

Workflow state type and position retain Linear's native meanings; the helper does not assume one universal state pipeline across teams.
Project/milestone progress is returned directly rather than recalculated from a partial issue list.
Cycle history arrays retain their native order and values without inventing dates, merging unequal arrays or deriving a burn-down timeline without provider context.
Timeless dates and timestamps remain their native JSON scalars.
Multiple calls are not a shared snapshot, and issue updatedAt alone is not asserted to be a complete incremental watermark for comment/history/label changes.

These reads preserve the existing `outcome`, `httpStatus`, `data` and safe `errors` envelope.
Confirmed GraphQL data remains available with `outcome: partial` when an error accompanies it.
No-data errors on HTTP 200 remain explicit error outcomes; HTTP 400 rate-limit envelopes retain their actual status and safe RATELIMITED code.
Missing optional relationship data is not silently replaced, and no request is replayed automatically.
The existing read access and native API key versus OAuth Bearer semantics apply; no additional scope or OAuth grant is invented.

`test/linear-resources.test.ts` adds targeted synthetic coverage for history fields/cursors, label-filter variable mapping, comment partial results, safe no-data/HTTP400 errors and bounded inputs.
The existing registry-driven tests also exercise every added operation's single POST, variables, exact GraphQL origin, safe error handling and credential behavior.
The resource and registry suites continue to cover these reads; the portfolio section below records the expanded verification.
Offline official-schema validation supplements those synthetic contracts; neither proves live workspace visibility, token validity, history completeness or runtime performance.
No live Linear action, credentials or data was used.


## Portfolio, project updates and directional relations

The package now exposes 29 named operations while preserving linearProvider, the existing read helpers and mutation IDs.
Eight additional queries add visible initiatives, initiative projects, project updates, one milestone and directional issue relations.
The current official SDK schema was fetched publicly and all 29 GraphQL documents validated offline against [commit 2ca00918e3ae699a0aa1a6b07330b433397cd201](https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql).
This proves field/argument compatibility with that published schema, not a workspace's entitlement, feature availability or returned data.

| Operation | Reporting contract |
| --- | --- |
| linear.initiatives.list | One visible initiative page, native status/health/dates and optional archived inclusion |
| linear.initiatives.get | One initiative record by ID |
| linear.initiatives.projects | One initiative project page, with explicit includeSubInitiatives flag |
| linear.projects.updates | One project status-update page, with body omitted by default |
| linear.project-updates.get | One update, optionally resolved within projectId, with body omitted by default |
| linear.milestones.get | One milestone's native status/progress/target and project identity |
| linear.issues.relations | One outgoing relation page preserving source issue and target relatedIssue |
| linear.issues.inverse-relations | One incoming relation page preserving the same source/target meaning |

Issue histories, current label membership, workspace/team labels, project milestone pages and project/cycle issue reporting remain available through the preceding resource helpers.
Relations are not inferred from issue history, and history label deltas are not treated as the current label set.
A blocks relation means the source issue blocks relatedIssue; a duplicate relation identifies the source as duplicate of relatedIssue.
The incoming query changes which relations are selected, not the interpretation of those two fields.
Project progress and initiative health/status are provider values, not recomputed from a partial connection.

Connections accept first 1-100 (default 25) and after, and return the provider's pageInfo with endCursor/hasNextPage.
Keep ID, filters, archived/sub-initiative flags and ordering unchanged when passing a cursor to the same connection.
A short nodes page can still have hasNextPage true; do not infer completion from its length.
Project-update Markdown body is included only when includeBody is explicitly true through a GraphQL include directive.
No comments, reactions, diff documents or recursively nested projects/issues are expanded with these reports.
The shared 8 MiB response bound still applies, so use smaller pages for large update bodies.
See [Linear pagination](https://linear.app/developers/pagination).

Personal API keys remain raw Authorization values and OAuth access tokens remain Bearer values at the exact api.linear.app origin.
The shipped OAuth template uses the documented default user actor with read scope and public S256 PKCE, including client_id-only refresh for PKCE-issued credentials.
Current Linear documentation describes 24-hour authorization-code access tokens and rotating refresh tokens that expire 30 days after issuance; the engine uses expires_in and the replacement token response rather than assuming a permanent grant.
Revoked/expired refresh credentials require reconnecting, and no provider request is automatically replayed after failure.
See [current OAuth scope, actor and renewal rules](https://linear.app/developers/oauth-2-0-authentication).

The default user actor's read access remains bounded by that user's account/team/workspace permissions.
API keys may have their own team/permission restrictions; an initiative or project can be inaccessible even when its ID is known.
If an operator deliberately configures app-actor authorization, Linear documents initiative:read as an app-only permission for initiatives; actor selection alone is not a permission and this package does not silently add that scope or switch actors.
No app-actor/client-credentials template was introduced in this phase.
Named operation options are empty, so they do not independently restrict the connection to selected teams or project IDs; enforce narrower audiences/credentials and application policy where needed.
The same definition audience can submit native queries and mutations at the Linear GraphQL endpoint with the connected identity’s permissions.
Limit API key permissions and team access or OAuth scopes, and choose sites trusted with the resulting access.

GraphQL no-data errors, partial data plus errors and HTTP400 rate-limit envelopes preserve their explicit existing outcomes and safe error codes.
Feature/permission failures never become empty successful portfolios, and returned data is not evidence of complete audit or cross-team coverage.
No customer or member-profile data, write, archive, issue linking or project update publication was added.

`test/linear-portfolio.test.ts` adds eighteen synthetic checks over both real API-key/OAuth templates, all eight documents, variables/cursors/body opt-in, directional relations and permission/partial outcomes.
The expanded Jira/Linear suites pass 88 synthetic local tests, with typecheck and owned-file formatting checks passing.
No live Linear workspace, OAuth grant, project update, initiative entitlement or production action was accessed.

## Typed SLA, state-span and customer-request analytics

Four additional reads fill gaps without duplicating the existing issue history, cycle histories, milestone and project-update reports.
`linear.issues.sla` returns current issue estimate, workflow state, started/completed/canceled timestamps, triage timestamps and nullable SLA start/risk/breach target timestamps/type.
These are provider facts, not a computed breach verdict, SLA policy definition or promise that every team has SLA features enabled.
`linear.issues.state-history` returns one cursor page of state spans with state ID, nullable state object, start time and nullable ongoing end time.
It complements `linear.issues.history`, which already reports recorded estimate/state changes and other before/after deltas.
Neither endpoint is described as an immutable audit ledger or a complete revision store.

`linear.projects.health` returns typed native health, health-updated time, progress, scope, lifecycle dates, target date and current project status.
Use existing `projects.milestones`, `milestones.get` and `projects.updates` for their separate paginated detail; this report does not invent a milestone health rollup.
Existing `cycles.get` already exposes native cycle progress and issue-count/scope history arrays, so no second cycle metric operation was added.
Those arrays still have no inferred calendar alignment, universal estimate unit or recomputed velocity.

`linear.issues.customer-requests` uses the schema's `customerNeeds` connection filtered by the supplied issue ID.
It projects request ID, priority, timestamps and compact issue/project/customer IDs, omitting bodies, content, names, contact profiles, URLs and attachments.
Feature availability and underlying issue/customer permissions remain authoritative; a successful grant does not imply that customer requests or SLAs are available in every workspace.
These reads use the existing Linear API-key or OAuth connection and add no token acquisition, write scope or customer impersonation.

All new responses have endpoint-specific schemas and local 100-node connection bounds; the requested `first` is also enforced.
Each cursor/pageInfo belongs to one connection and callers explicitly request subsequent pages.
Null issue/project roots return `unavailable`, errors without usable roots return `error`, and usable data accompanied by errors stays `partial` with safe existing error codes.
Missing required fields, wrong entity/filter identities and oversized pages fail explicitly rather than returning loosely typed success.
HTTP 400 GraphQL errors and HTTP 429 remain distinguishable without replay.

Sources: [Linear GraphQL access and schema](https://linear.app/developers/graphql), [official SDK schema](https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql), and [SDK access model](https://linear.app/developers/sdk).
The current publicly published schema was downloaded again and all four executable documents passed GraphQL validation against that schema; no authenticated tenant introspection was performed.
`test/linear-analytics.test.ts` covers typed roots, cursors, privacy projections, nulls, partial errors, HTTP 400 limits and malformed/oversized responses.
Existing generic document tests retain their prior 29 operations; the four typed operations use dedicated valid-root fixtures rather than an unrelated synthetic `fixture` GraphQL field.
