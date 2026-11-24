# Jira Cloud

The `jira-cloud` template connects an Atlassian account with a scoped API token.
Use `jira-cloud-oauth` to let each viewer authorize an Atlassian integration in their browser.
The `jira` provider package adds 19 named operations for project discovery, JQL search, issue changes, comments, worklogs and Jira Software reporting.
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
All named operations require a static connection and the public gateway host.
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

`test/jira-resources.test.ts` adds thirteen synthetic registry/wire tests covering all ten operations, exact gateway routes, Software replacement/token paging, state-list serialization, projection, invalid inputs, millisecond ranges, malformed success/403/429 errors and no replay.
Together with existing Jira tests, `node --test test/jira.test.ts test/jira-resources.test.ts` passes seventeen tests.
No live Jira account, Software entitlement, OAuth consent, issue history, comment, worklog, board or transition was accessed or changed.
