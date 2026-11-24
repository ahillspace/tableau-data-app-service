# Jira Cloud

The `jira-cloud` template connects an Atlassian account with a scoped API token.
Use `jira-cloud-oauth` to let each viewer authorize an Atlassian integration in their browser.
The `jira` provider package adds 30 named operations for project discovery, JQL search, issue changes, comments, worklogs, Jira Software and Service Management reporting.
Each invocation makes one upstream request and returns one response page or object.
Native routing remains available for other Jira endpoints and payload shapes.

## Choose the authentication and site

For a static connection, use the Atlassian account email as the Basic username and its scoped API token as the password.
Atlassian documents this combination at the public `https://api.atlassian.com/ex/jira/{cloudId}` gateway in [account API-token guidance](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/).
The template allows exactly `https://api.atlassian.com`, with no tenant hostname wildcard.
A binding's `options.cloudId` selects the site; it is not a credential or an organization ID.
The token's scopes and Jira permissions still determine access to that site and its projects.

Find the exact site's cloud ID through its administrative UI or open `https://YOUR_SITE.atlassian.net/_edge/tenant_info` in your browser, as described in [Atlassian's cloud-ID guide](https://support.atlassian.com/jira/kb/retrieve-my-atlassian-sites-cloud-id/).
OAuth users can also discover the cloud ID for each granted site with `jira.sites.list`.
Copy the returned UUID into each binding's options.
No tenant URL is supplied as an operation input, and no returned `self` URL is followed automatically.
Cloud ID options provide defaults for named operations; the definition's API-host policy remains the native routing boundary, so they do not restrict all native traffic to one cloud ID.

An older API token without scopes commonly uses the tenant-local `https://YOUR_SITE.atlassian.net/rest/api/3` API instead.
That is a separate native definition with one exact tenant host and the appropriate Basic credential; it is not interchangeable with this gateway template.
See [Basic authentication](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/).
This package does not support Jira Data Center or Server.

Atlassian [OAuth 2.0 (3LO)](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) uses Bearer credentials through the public gateway and `GET /oauth/token/accessible-resources` to discover granted sites.
It requires `audience=api.atlassian.com`, consent, registered app scopes and `offline_access` for rotating refresh tokens.
Register the service's `/v1/oauth/callback` redirect URL with your Atlassian integration.
Select `jira-cloud-oauth`, enter the application's client ID and set its client secret using the definition's write-only secret field.
The template requests `read:jira-work` and `offline_access`.
To allow writes, enable the applicable Jira write scope in Atlassian and in the definition and ask the viewer to authorize it.
The service exchanges the authorization code and rotating refresh token using Atlassian's documented JSON format.
Attach `jira.sites.list` with empty options to list sites that the connected user can access, then use the selected site's ID as the `cloudId` binding option for Jira issue operations.
The static API-token template requires manual token replacement when its token expires.

## Configure the service

Create a definition from the `jira-cloud` catalog template, give it a definition ID such as `jira-work`, select its trusted-site audience and leave personal ownership when each viewer should use their own Atlassian account.
For shared ownership, an operator must deliberately configure the shared account and audience through the normal definition API.
Tokens are write-only inputs sealed by the service.
Do not place them in an operation binding, URL, app source or saved JSON file.

Attach the named operations the Data App needs.
For example, this operation map enables project discovery and JQL search for one cloud site:

```json
{
  "operations": {
    "jira.projects.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "cloudId": "12345678-1234-4234-8234-123456789abc" }
    },
    "jira.issues.search": {
      "contractMajor": 1, "enabled": true,
      "options": { "cloudId": "12345678-1234-4234-8234-123456789abc" }
    }
  }
}
```

Replace the example UUID with your site's real cloud ID.
Add the other operations below with the same option shape when needed.
Updating the operations map replaces the map, so include existing bindings that should remain enabled.
The operator applies it using `tdas definitions update jira-work operations.json`.
Issue/platform/Software operations accept static scoped API-token or authorization-code connections at the public gateway.
`jira.sites.list` requires authorization_code specifically, because it reads the viewer's OAuth accessible-resource grant.
The local requirements validate authentication method and host, while Atlassian enforces actual scopes, project permissions and product access.
They contain no token-management operations and do not bypass Jira authorization.

For a personal connection, collect the account email and token in the app's setup UI and submit the typed credential through the existing SDK:

```ts
await service.setCredential("jira-work", {
  kind: "basic", username: accountEmail, password: scopedApiToken,
});
```

Discard the token from UI state after setup; the SDK never returns the stored value.
Select the required upstream token scopes during Atlassian token creation.
The definition's scopes metadata does not change a static token's grants.
For each REST method, consult its linked documentation for current granular scope alternatives, project permissions and app access rules.
Jira's classic OAuth scope names in the REST documentation are not a substitute for checking the scoped API-token creation options.

## Named operation catalogue

| Operation | Request and result | Official contract |
| --- | --- | --- |
| `jira.projects.list` | GET project search with optional `query`, `startAt`, `maxResults`; returns `values`, `startAt`, `maxResults`, `isLast`. | [Projects](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/#api-rest-api-3-project-search-get) |
| `jira.fields.list` | GET `/field`; returns the visible system/custom field array, not a paginated field search or project create-field contract. | [Fields](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get) |
| `jira.create.issue-types` | GET one page of create-eligible issue types for `projectIdOrKey`; returns `issueTypes`, `startAt`, `maxResults`, `total`. | [Create issue types](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-createmeta-projectidorkey-issuetypes-get) |
| `jira.create.fields` | GET one page of create-field metadata for `projectIdOrKey` and `issueTypeId`; returns `fields`, `startAt`, `maxResults`, `total`. | [Create fields](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-createmeta-projectidorkey-issuetypes-issuetypeid-get) |
| `jira.issues.search` | POST enhanced `/search/jql`; accepts `jql`, `nextPageToken`, `maxResults`, `fields`, `fieldsByKeys`, `reconcileIssues`; returns `issues`, `isLast` and optional/nullable `nextPageToken`. | [Enhanced JQL search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-search-jql-post) |
| `jira.issues.get` | GET an exact `issueIdOrKey`, with optional `fields` and `expand`; preserves returned issue fields. | [Get issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get) |
| `jira.issues.create` | POST one issue; requires project ID/key, issue-type ID and summary, with optional ADF description and additional custom fields; returns Jira's confirmed `id`, `key`, `self`. | [Create issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post) |
| `jira.comments.add` | POST an ADF `body` to an exact `issueIdOrKey`; returns the created comment including its ID. | [Add comment](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/#api-rest-api-3-issue-issueidorkey-comment-post) |

The named contracts bound page sizes to 1-100 when specified.
`fields.list` is deliberately the upstream unpaged endpoint; a result larger than the named JSON response bound fails explicitly rather than truncating silently.
Field names and custom-field IDs are tenant-specific.
The create-field metadata identifies required fields and allowed values for the chosen project and issue type; the global field catalogue alone cannot establish what can be submitted.
The ADF contract validates the document envelope, while Jira validates its nested rich-text nodes and context-specific content.
Use native routing when you need additional options such as comment visibility, issue properties, transition actions or advanced create payloads.

## Search, create and comment from a Data App

With the relevant operations attached, use the personal connection to find project metadata and create an issue.

```ts
const definition = "jira-work";
// With an OAuth connection, read the site IDs and scopes granted by this viewer.
const sites = await service.capability(definition, "jira.sites.list", {});
const projects = await service.capability(definition, "jira.projects.list", { maxResults: 25 });
const types = await service.capability(definition, "jira.create.issue-types", {
  projectIdOrKey: "DEMO", maxResults: 25,
});
// Choose a returned project and issue type in the UI; these IDs are examples.
const metadata = await service.capability(definition, "jira.create.fields", {
  projectIdOrKey: "DEMO", issueTypeId: "10001", maxResults: 25,
});
const page = await service.capability(definition, "jira.issues.search", {
  jql: "project = DEMO ORDER BY created DESC",
  fields: ["summary", "status"], maxResults: 25,
});
// Supply every required project-specific field established by metadata.
const created = await service.capability<{ id: string; key: string; self: string }>(
  definition, "jira.issues.create", {
    fields: { project: { key: "DEMO" }, issuetype: { id: "10001" }, summary: "Review revenue report" },
  },
);
await service.capability(definition, "jira.comments.add", {
  issueIdOrKey: created.key,
  body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [
    { type: "text", text: "Report reviewed in the Data App." },
  ] }] },
});
```

For enhanced search, pass the returned nonempty `nextPageToken` with the same JQL and field choices on the next invocation; stop at `isLast` or no continuation token.
Keep the token opaque and do not substitute `startAt` from an older search endpoint.
Search is not an immediate consistency guarantee after a write; use the returned issue key for a direct read and consult Jira's `reconcileIssues` behavior when needed.
For project and create-metadata pages, advance `startAt` according to the returned page and total/end markers; the service does not fetch additional pages automatically.
The package never follows returned pagination URLs.

A native request uses the same gateway and connection, for example:

```ts
const response = await service.fetch("jira-work", `/ex/jira/${cloudId}/rest/api/3/myself`, {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Jira HTTP ${response.status}`);
const currentAccount = await response.json();
```

Native responses preserve Jira's status and body; named responses use the shared bounded JSON reader and validate the method's envelope.
Named HTTP failures become `provider-http-error`, rate limits become `provider-rate-limited`, and malformed or oversized responses fail explicitly.
A valid whole-seconds `Retry-After` is exposed as `ServiceError.retryAfterSeconds`.
Neither path retries a business request automatically.
After an interrupted create or comment, the mutation may already have occurred; inspect Jira before resubmitting, and retain any confirmed issue or comment IDs.
Do not interpret an HTTP error, a transport timeout or JSON decoding failure as proof that no mutation happened.

## Verification and limits

`node --test test/jira.test.ts` covers template validation and binding, one complete mocked gateway journey, Basic credential placement, exact native paths, opaque search continuation including a null terminal token, create/comment HTTP 201 responses, custom-field preservation, malformed envelopes, HTTP errors, rate limits and no retries.
Routes and envelopes were checked against Atlassian's [published REST v3 OpenAPI](https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json).
These are local contract tests, not a live Jira permission, token-consent or tenant-configuration check.
No live private API request, credential, issue or comment was created during verification.

## Extended resource and Jira Software reads

The package now includes ten additional resource reads in `src/extensions/jira/resources.ts`.
They reuse the existing connection and fixed `cloudId` gateway authority without enabling a new credential flow or automatically broadening scopes.
All operations issue one GET, return the method's bounded native page/envelope with selected fields, and never follow returned pagination URLs.

| Operation | Route after `/ex/jira/{cloudId}/rest/` | Paging |
| --- | --- | --- |
| `jira.issues.changelog` | `api/3/issue/{issueIdOrKey}/changelog` | Offset page, oldest history first. |
| `jira.comments.list` | `api/3/issue/{issueIdOrKey}/comment` | Offset page and explicit creation-order choice. |
| `jira.worklogs.list` | `api/3/issue/{issueIdOrKey}/worklog` | Offset page, optional started-time bounds. |
| `jira.projects.versions` | `api/3/project/{projectIdOrKey}/version` | Offset page with query/state/order filters. |
| `jira.issues.links` | `api/3/issue/{issueIdOrKey}?fields=issuelinks` | One visible link field. |
| `jira.issues.transitions` | `api/3/issue/{issueIdOrKey}/transitions` | Available transition discovery. |
| `jira.software.boards.list` | `agile/1.0/board` | Visible board offset page. |
| `jira.software.sprints.list` | `agile/1.0/board/{boardId}/sprint` | Offset page with optional active/future/closed state filters. |
| `jira.software.boards.issues` | `software/1.0/board/{boardId}/issue` | Opaque next-page token. |
| `jira.software.sprints.issues` | `software/1.0/sprint/{sprintId}/issue` | Opaque next-page token. |

The official [issue API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/), [comments](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/), [worklogs](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-worklogs/), and [project versions](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-project-versions/) define the platform contracts.
The [Board API](https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/) and [Sprint API](https://developer.atlassian.com/cloud/jira/software/rest/api-group-sprint/) define the Software contracts.
Routes, parameters, deprecation flags, security declarations and response examples were checked against the [current platform OpenAPI](https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json) and [Software OpenAPI](https://dac-static.atlassian.com/cloud/jira/software/swagger.v3.json).
The old `agile/1.0/board/{id}/issue` and sprint issue routes are deprecated in that source; these helpers use their current `software/1.0` replacements rather than adding a new dependency on legacy offset issue reporting.

All platform resource reads above accept the existing classic `read:jira-work` grant, subject to the caller's actual permissions and issue security.
Software reads require additional granular scopes; the default platform template does not silently acquire them.
For an opt-in Software connection, configure the needed scopes and obtain fresh consent before calling those operations.
Board discovery requires `read:board-scope:jira-software` and `read:project:jira`.
Sprint discovery requires `read:sprint:jira-software`.
Board issue reporting requires `read:board-scope:jira-software` and `read:issue-details:jira`.
Sprint issue reporting requires `read:sprint:jira-software`, `read:issue-details:jira` and `read:jql:jira`.
The [Software scope guide](https://developer.atlassian.com/cloud/jira/software/scopes-for-oauth-2-3LO-and-forge-apps/) describes this separate authority.
Scopes never override project permissions, product access or board visibility.
For example, the board issue endpoint documents an empty result when the caller cannot view the board; emptiness does not prove that the board has no issues.
Boards that do not support sprints can fail sprint discovery; no synthetic empty sprint list is substituted.

Offset pages default to `startAt: 0` and `maxResults: 50`, capped locally at 100.
Worklog start bounds are Unix epoch milliseconds and must be ordered when both are supplied.
Use returned `startAt`, `maxResults`, `total` and/or `isLast` to plan the next call; a server may cap the requested size.
Software issue pages instead accept `nextPageToken` and `maxResults`, preserving nullable terminal tokens and `isLast`.
Keep tokens opaque and use the same board/sprint, JQL and field contract on continuation.
No total or offset is invented for token pages.
All searches/pages reflect caller visibility and can change while work is updated; they are not a database snapshot.

Changelog items retain field identifiers and before/after strings, which can include sensitive application values.
Comment/worklog bodies retain ADF; compact authors include account ID/display name when provided, while email/avatar/profile data is omitted.
Worklogs preserve seconds spent and native timestamps rather than converting them into inferred staffing/utilization metrics.
Version reads expose release and archival state/dates without changing them.
Link reads preserve inward/outward semantics and compact linked issue status/summary.
Transition discovery reports available transitions without bypassing workflow conditions or executing a transition.
Software issue reports fix fields to summary, status, type, project, priority, creation/update/resolution dates, sprint/closed sprint and flagged metadata.
They do not request full comment, worklog, description or arbitrary custom-field payloads.
Use the existing explicitly selected issue/native interfaces for a broader reporting contract.

`test/jira-resources.test.ts` provides twenty synthetic registry/wire tests covering all fifteen resource operations, exact gateway routes, Software replacement/token paging, state-list serialization, projection, invalid inputs, millisecond ranges, malformed success/403/429 errors and no replay.
Together with existing Jira tests, `node --test test/jira.test.ts test/jira-resources.test.ts` passes seventeen tests.
No live Jira account, Software entitlement, OAuth consent, issue history, comment, worklog, board or transition was accessed or changed.


## Current auth/search audit and additional reporting reads

The named Jira package now contains 24 operations and keeps the existing jiraProvider export and IDs compatible.
The platform and Software reads accept both static and authorization_code connections; only sites.list is OAuth-only.
For static scoped tokens, the account email/token Basic placement at api.atlassian.com is documented by [Atlassian account-token guidance](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/).
For OAuth, the existing confidential JSON code/rotating-refresh flow and public gateway remain unchanged.
Local requirements check auth method and host, but do not independently prove that an upstream token has each method's required scope or Jira permission.

Enhanced search remains POST /rest/api/3/search/jql, with opaque nextPageToken rather than startAt.
It accepts the classic read:jira-work grant; its current POST granular alternative includes read:issue-details:jira, read:field.default-value:jira, read:field.option:jira, read:field:jira and read:group:jira.
Explicitly request reporting fields instead of relying on changing/default field selection, and carry the same JQL/fields through continuation.
The current [enhanced-search reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-search-jql-post) and published OpenAPI were checked for this audit.
The default OAuth template retains read:jira-work and offline_access; no write or Software grant was silently added.

Use the separate jira-software-oauth template when intentionally enabling the Software reads.
It requests read:jira-work, read:board-scope:jira-software, read:project:jira, read:issue-details:jira, read:sprint:jira-software, read:jql:jira and offline_access.
Configure these scopes in the Atlassian integration and obtain fresh consent; copying a template alone does not grant product access or board visibility.
The static token route still requires selecting the applicable upstream token grants during token creation.
No connection can bypass Jira issue security, app access rules or product permissions.

| Additional operation | Bounded contract |
| --- | --- |
| jira.issues.changelogs.bulk | POST /api/3/changelog/bulkfetch with issueIdsOrKeys, optional fieldIds and opaque nextPageToken |
| jira.versions.get | GET /api/3/version/{versionId}, release/archival state and dates |
| jira.software.boards.backlog | GET /software/1.0/board/{boardId}/backlog, fixed issue-reporting fields and token page |
| jira.software.boards.sprint-issues | GET /software/1.0/board/{boardId}/sprint/{sprintId}/issue, board-specific sprint issue page |
| jira.software.boards.versions | GET /agile/1.0/board/{boardId}/version, offset page and optional released filter |

Bulk changelog requests are locally limited to 100 issues, ten distinct field IDs and 1,000 change histories per page (default 100).
The upstream API permits larger issue/page limits; these helpers intentionally choose smaller data-app bounds.
Changelogs remain grouped by issueId, sorted by oldest change date and issue ID according to the provider, with nullable terminal tokens preserved.
Keep the issue/field filters unchanged when continuing; a page need not contain history for every requested issue.
The single-issue history helper also enforces its requested page bound, and each returned history is bounded to 1,000 field changes.
Historical before/after values can contain sensitive user-entered content, so request only necessary field IDs and expose the resulting report to an appropriate audience.
The bulk method supports classic read:jira-work or the documented granular alternative read:issue-meta:jira, read:avatar:jira and read:issue.changelog:jira.
See [bulk changelogs](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-changelog-bulkfetch-post).

Release reads accept classic read:jira-work or granular read:project-version:jira; see [versions](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-project-versions/).
Board backlog uses read:board-scope:jira-software plus read:issue-details:jira, board-sprint issues use read:sprint:jira-software plus read:issue-details:jira and read:jql:jira, and board versions use read:board-scope:jira-software.
These facts come from the current [Software Board reference](https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/) and [official Software OpenAPI](https://dac-static.atlassian.com/cloud/jira/software/swagger.v3.json).
The enhanced Software routes replace deprecated agile issue/backlog routes; existing sprint and board issue helpers keep their enhanced routes.
Software token-page inputs now also accept reconcileIssues for explicit read-after-write reconciliation requests, without executing any issue change.

Twenty-four local Jira tests pass across the existing workflow suite and extended resources, including all new wires, Software OAuth binding, bulk body/token constraints, terminal tokens, aggregate history bounds and safe errors.
No production Jira tenant, scoped token, OAuth consent or Software entitlement was exercised.

## Receive signed Jira admin webhooks

The jira-admin-events template receives secure Jira Cloud admin webhooks using the existing raw-body HMAC verifier.
Create a dedicated shared event definition, set its audience deliberately, and replace the event account literal REPLACE_WITH_EXACT_CLOUD_ID with the exact site's cloud ID before enabling it.
Use a unique high-entropy signingSecret for that definition through the normal sealed definition-secret API, and put the same secret in the Jira admin webhook's Secret field.
This inbound secret is separate from the scoped API token or OAuth client/connection used for outbound Jira reads.
The event template uses authentication none and cannot turn its signingSecret into an outbound Authorization credential.

Register the public HTTPS callback `{service origin}/v1/events/ingest/{definitionId}` in Jira Administration, or use the admin `/rest/webhooks/1.0/webhook` registration product under the appropriate Jira administrative authority.
This package does not create or modify the remote webhook, require a Jira admin token in the Data App, or store its callback secret in public configuration.
Choose only the issue events and JQL project scope needed by the report.
The preset projects event type, issue ID/key, project ID, changelog ID and timestamp, omitting issue descriptions, comments, user profiles and before/after text.
Non-issue admin events require a separately reviewed projection because their entity IDs have different payload paths.
See [Jira Cloud secure admin webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks).

The verifier requires `X-Hub-Signature: sha256=<hex HMAC>` over the exact original request bytes.
It compares the digest in constant time and does not parse/re-serialize JSON before authentication.
Missing/invalid signatures fail; no unsigned fallback or invented challenge is enabled.
Atlassian's published test vector uses secret `It's a Secret to Everybody` and payload `Hello World!`, producing digest `a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9`.
The test checks that vector and confirms it passes signature verification before the non-JSON payload is rejected by the business-event parser.

This contract is specifically for secret-configured admin webhooks.
Do not assume it applies to OAuth/Connect dynamic `/rest/api/3/webhook` registration, Connect JWT verification, Forge events or Data Center installations.
Those are separate registration/authentication products; dynamic Cloud webhooks also have their own expiration/renewal lifecycle.
No such subscription lifecycle or JWT verifier is added here.

The preset intentionally does not use X-Atlassian-Webhook-Identifier as its trusted event ID because that header is not included in the payload HMAC.
It uses the existing SHA-256 raw-body digest fallback, so byte-identical retries retain the same event ID even if unsigned headers change.
Jira's tenant-unique identifier and retry-count headers can be useful external diagnostics, but they do not add signed freshness or tenant proof.
The fixed site account is configuration bound to the webhook secret, not a site identifier proven by a signed field in every Jira payload.
Use distinct secrets for different sites/definitions and enforce the provider's project/issue visibility at registration and report consumption.

Raw-body HMAC does not include a mandatory signed nonce or receive-time window in this preset.
A captured valid delivery can be replayed later and still verify, and semantically identical deliveries with different JSON bytes produce different digest IDs.
The event service has no durable replay ledger; applications must deduplicate by event ID as appropriate and re-read authorized Jira state when they need current truth.
Jira retries can duplicate events, while SSE/Redis disconnection can lose them; these notifications are invalidation signals, not a complete audit log.
See the [documented retry policy](https://developer.atlassian.com/cloud/jira/platform/webhooks/#retry-policy).

`test/jira-admin-events.test.ts` verifies the official vector, exact bytes, site binding, digest identity, safe payload projection and missing/wrong/duplicate signature failure using synthetic data.
No Jira admin webhook or production subscription was registered or invoked.

## Jira Service Management Cloud reporting

Six `jira.jsm.*` reads extend the same `jiraProvider` export with a distinct `/rest/servicedeskapi` product API under the existing exact Cloud gateway.
Use `cloudId` from accessible-resource discovery and a granted Jira Service Management site, not a Jira Software board ID or an unrelated site identifier.
The route is `https://api.atlassian.com/ex/jira/{cloudId}/rest/servicedeskapi/...`.
Existing platform and Software operation routes and requirements are unchanged.
Configure a compatible existing OAuth definition with classic `read:servicedesk-request` for service desks, request types and customer requests, plus `read:jira-work` for queues, queue issues and SLAs, and `offline_access` if refresh is desired.
These are separately documented product permissions; ordinary Software/platform consent does not imply customer request access or an agent license.
The default Jira OAuth preset does not silently gain additional JSM scopes; configure explicit consent before attaching these reads.
Existing static scoped-token Basic definitions can also route the gateway where the token's JSM scopes and account permissions allow it.
No anonymous, customer impersonation or organization-wide admin grant is inferred.

- `jira.jsm.desks.list`: discover service desks visible to the authenticated account; bind `cloudId`.
- `jira.jsm.request-types.list`: list request type IDs, names and restriction metadata in operator-bound `serviceDeskId`; optionally search by name/description without expanding form fields.
- `jira.jsm.requests.list`: list customer request identities, created date and current status in operator-bound `serviceDeskId`; default ownership is the caller's owned requests, with explicit participated/all-organizations choices and an open/closed status filter.
- `jira.jsm.requests.slas`: list SLA metrics/cycles for one operator-bound `issueIdOrKey`; callers cannot replace that request identity.
- `jira.jsm.queues.list`: list agent queues in operator-bound `serviceDeskId`; counts require explicit `includeCount: true`.
- `jira.jsm.queues.issues`: list one caller-selected queue ID in the bound service desk, projecting issue identity and a small status/priority/date/summary field set.

SLA and queue reads require the service desk's agent permission.
SLA reads additionally require Browse Projects and visibility under issue security or custom permission schemes.
Customer request lists are limited to requests visible to the caller and depend on customer/agent permissions; ownership filters do not bypass those rules.
The deprecated customer-request ownership value `ALL_REQUESTS` is deliberately not exposed; the same string remains a documented status filter and has a different meaning there.
Queue issue fields depend on the queue configuration, so absent summary, status or date fields remain absent rather than being fetched from a broader endpoint.
Customer reporters, participants, request form values, comments, attachments, queue JQL and provider links are omitted.
Native definition routing and audiences remain separate authority controls.

Each read accepts `start` and `limit` (1-100), returns one native values page and a computed `nextStart` when `isLastPage` is false.
Provider links are neither returned nor followed, and inconsistent offsets, sizes, desk identities, empty nonfinal pages and oversized pages fail explicitly.
The provider can impose a smaller page limit.
SLA completed cycles are not independently paginated; the helper preserves up to 1,000 cycles per metric and fails above that local bound.
Negative remaining milliseconds, breached state, paused state and calendar-hours state are retained without deriving an invented wall-clock SLA or response-time average.
Shared HTTP/429 failures retain bounded safe retry hints without automatic replay.

Sources: [JSM Cloud gateway and authentication](https://developer.atlassian.com/cloud/jira/service-desk/rest/intro/), [service desks, request types and queues](https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-servicedesk/), [requests and SLA cycles](https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-request/), and the [official current OpenAPI schemas and operation scopes](https://dac-static.atlassian.com/cloud/jira/service-desk/swagger.v3.json).
The OpenAPI marks the listed classic scopes current and granular JSM alternatives beta; use the selected scope family deliberately rather than assuming equivalence across products.
Synthetic route/projection, SLA-state and failure checks are in `test/jira-jsm.test.ts`, alongside the existing Jira suites.
No real service desk, customer request or agent account was accessed.
