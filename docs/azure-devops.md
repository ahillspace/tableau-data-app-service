# Azure DevOps and Analytics reporting

The `azure-devops` package provides eight read operations for projects, work items, builds, pipeline identities, classic releases and Analytics OData.
It targets Azure DevOps **Services** in the commercial cloud, not arbitrary Azure DevOps Server/TFS installations or national-cloud variants.
No operation queues a build, runs a pipeline, creates a release, edits work items or installs credentials.
Each invocation makes one upstream request with no automatic retry or hidden query fanout.

## Bind one organization

Replace all three reserved API bases in the selected template before saving:

| Placeholder | Exact replacement |
| --- | --- |
| `https://devops.invalid/organization` | `https://dev.azure.com/YOUR_ORGANIZATION` |
| `https://releases.invalid/organization` | `https://vsrm.dev.azure.com/YOUR_ORGANIZATION` |
| `https://analytics.invalid/organization` | `https://analytics.dev.azure.com/YOUR_ORGANIZATION` |

Set the same lowercase organization name in each binding's `options.organization`.
Remove unused API bases from the definition when the corresponding release/Analytics operation is not needed.
These are separate literal allowlisted bases with a fixed organization path, not a tenant wildcard.
The router's exact definition allowlist is authoritative; changing an operation's options cannot authorize another organization.
The package constructs fixed service URLs and never follows returned build, identity, artifact or release URLs.
Project-specific REST operations fix a UUID `options.projectId` discovered from `azure-devops.projects.list`.
Analytics separately fixes `options.projectName`, using the documented project-name URL form with percent encoding.
The current upstream identity remains the permission authority even inside a selected organization/project.

## Preferred Microsoft Entra delegated OAuth

Use `azure-devops-oauth` for an organization-backed Microsoft Entra application.
Replace `identity.invalid` in both authorization/token endpoints with `login.microsoftonline.com/TENANT_UUID` and keep `/oauth2/v2.0/authorize` and `/oauth2/v2.0/token` respectively.
Use one explicit organizational tenant UUID, register the service's exact Web callback and set the application client ID.
Seal its confidential client secret through the service's normal definition-secret API.
The preset uses S256 PKCE, form `client_secret_post`, expiry mapping and rotating refresh-token support through existing service primitives.
It requests `offline_access` and `499b84ac-1321-427f-aa17-267ca6975798/.default` for the Azure DevOps resource.
Configure and consent the minimum appropriate Azure DevOps delegated API permissions on the application first; `.default` requests those configured permissions and is not itself a read-only authorization boundary.
The named operations constrain which reads this package performs but do not reduce the token's upstream grants.
The [Entra integration guide](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra-oauth?view=azure-devops) identifies this resource and distinguishes delegated users from service principals/managed identities.
A Microsoft Graph or Azure Resource Manager token is not a substitute Azure DevOps token.

This preset is for delegated organizational users; it does not install managed identity, app-only service principal membership or consumer Microsoft-account support.
The connected user still needs Azure DevOps organization membership, appropriate access level and project/resource permissions.
Expired/revoked refresh grants require reconnecting rather than silently changing identity.
Do not copy the old `app.vssps.visualstudio.com/oauth2` assertion flow from generated REST security sections into a new application.
Microsoft's [legacy OAuth notice](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/azure-devops-oauth?view=azure-devops) directs new integrations to Entra and documents deprecation of that older flow.

## PAT compatibility

`azure-devops-pat` uses static HTTP Basic authentication.
Seal a Basic credential with a harmless nonempty username such as `pat` and the PAT as password; no user password is requested or stored.
Azure DevOps itself also supports Base64 of `:PAT`, but this service requires a nonempty Basic username, so use `pat:PAT` through its credential setup.
PATs expire and require manual rotation; this template does not mint or refresh them.
Microsoft recommends [Entra authentication over PATs for production](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate?view=azure-devops).
Choose only required PAT read scopes, for example project reads, Work Items read (`vso.work`), Build read (`vso.build`), Release read (`vso.release`) and Analytics read (`vso.analytics`).
An Analytics PAT also needs the [documented Analytics access prerequisites](https://learn.microsoft.com/en-us/azure/devops/report/powerbi/client-authentication-options?view=azure-devops), including the relevant project access.
PAT scope labels and legacy `vso.*` documentation are not interchangeable with Entra consent configuration.

Both presets default to personal ownership.
A shared definition deliberately performs reads as one connected principal for its configured audience, not as each viewer's own Azure DevOps account.
Neither template grants project membership, bypasses work-item permissions or creates pipeline/service connections.

## Eight operations

| Operation | Request |
| --- | --- |
| `azure-devops.projects.list` | GET `/_apis/projects`, one header-paged organization result. |
| `azure-devops.work-items.wiql` | POST `/{projectId}/_apis/wit/wiql`, flat query IDs and `asOf`. |
| `azure-devops.work-items.batch` | POST `/{projectId}/_apis/wit/workitemsbatch`, explicit fields for up to 200 IDs. |
| `azure-devops.builds.list` | GET `/{projectId}/_apis/build/builds`, optional definition filter. |
| `azure-devops.builds.get` | GET one build by ID. |
| `azure-devops.pipelines.list` | GET `/{projectId}/_apis/pipelines`, identity metadata only. |
| `azure-devops.releases.list` | GET `/{projectId}/_apis/release/releases` on **vsrm**. |
| `azure-devops.analytics.work-items` | GET `/{projectName}/_odata/v2.0/WorkItems` on **analytics**. |

REST operations pin `api-version=7.1`.
See [projects](https://learn.microsoft.com/en-us/rest/api/azure/devops/core/projects/list?view=azure-devops-rest-7.1), [builds](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list?view=azure-devops-rest-7.1), [pipelines](https://learn.microsoft.com/en-us/rest/api/azure/devops/pipelines/pipelines/list?view=azure-devops-rest-7.1) and [classic releases](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/releases/list?view=azure-devops-rest-7.1).
Build output retains status/result, confirmed IDs, times, branch/version and compact definition/project identity.
A failed build is reporting data, not a successful build claim or a transport error.
Pipelines and releases omit configuration variables, logs, service connections, identity blobs and returned URLs.
Classic release reporting is separate from YAML pipeline execution and is never a trigger.

REST list input `top` is locally bounded to 1-200, default 50.
The result contains `count`, projected `value` and `continuationToken` from the case-insensitive `x-ms-continuationtoken` response header or null.
Pass that exact scalar token back with the same binding and filters until absent; do not infer another page from `count` alone or interpret it as a URL.
Some endpoints document numeric continuation values while others use opaque strings; preserve the provider-returned value without re-encoding its internals.
Do not reuse a token across services, projects or changed filters.

## WIQL is ID discovery, not field retrieval

WIQL returns references even when the SELECT lists additional fields.
This package accepts flat queries only and returns their IDs and `asOf`; tree/link query envelopes fail rather than being misrepresented as flat work items.
It limits requested IDs to at most 200 per query and does not invent a WIQL cursor.
For larger inventories, explicitly design bounded WIQL ranges or use the reporting API.
The project in the path supplies query context; it is not a substitute for an explicit project filter or upstream permissions.
Use `[System.TeamProject] = @project` when the desired query is restricted to the bound project.
See [WIQL](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/wiql/query-by-wiql?view=azure-devops-rest-7.1) and the [200-item batch reference](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/get-work-items-batch?view=azure-devops-rest-7.1).

```ts
const found = await service.capability<{
  asOf: string; workItems: { id: number }[];
}>("azure-devops", "azure-devops.work-items.wiql", {
  query: "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.State] <> 'Closed' ORDER BY [System.Id]",
  top: 200,
});
if (found.workItems.length) {
  const items = await service.capability("azure-devops", "azure-devops.work-items.batch", {
    ids: found.workItems.map(item => item.id),
    fields: ["System.Id", "System.Title", "System.State"],
    asOf: found.asOf,
  });
  renderWorkItems(items);
}
```

These are two explicit reads, not one supposedly atomic operation.
The batch uses `errorPolicy: Fail`, validates the returned ID set and does not silently omit a missing/inaccessible item.
Preserving `asOf` gives the supported historical field retrieval boundary; it does not bypass retention or authorization.
Requested work-item fields may contain rich text or identity objects; render them with their actual type and sanitize any HTML before display.
The default field list is compact; callers explicitly request extra fields rather than obtaining every custom field by default.

## Analytics OData has a different reporting contract

The operation uses stable `v2.0`, which Microsoft distinguishes from preview `v4.0-preview` in its [versioning guide](https://learn.microsoft.com/en-us/azure/devops/report/extend-analytics/odata-api-version?view=azure-devops).
It returns current WorkItems with fixed selection `WorkItemId,Title,WorkItemType,State,CreatedDate,ChangedDate` and ordering by WorkItemId.
An optional `options.filter` is an operator-bound OData expression; browser input cannot replace the projection, entity set or filter.
Analytics is eventually updated reporting data, not a live WIQL transaction or an arbitrary database SQL endpoint.
Capabilities and entity fields vary by API version; use [Analytics metadata](https://learn.microsoft.com/en-us/azure/devops/report/extend-analytics/analytics-metadata?view=azure-devops) before adding another projection.

Input `top` defaults to 1,000 and is bounded to 1-1,000 as a total query result cap, not an assertion that every work item was inventoried.
If a response includes `@odata.nextLink`, it is validated before being returned and before use as input `cursor`.
Validation requires the same HTTPS Analytics origin, organization, project-name path, stable version, WorkItems set, original selection/filter/order/top and one opaque `$skiptoken`.
No arbitrary next-link origin, fragment, duplicate parameter, changed projection or preview-version jump is accepted.
The provider constructs the fixed resource path and uses only that validated query; it never follows unrelated URLs.
A provider rewrite that changes these fixed semantics fails closed rather than broadening the query.
See [Analytics paging](https://learn.microsoft.com/en-us/azure/devops/report/analytics/analytics-query-parts?view=azure-devops).

```ts
const page = await service.capability<{
  value: { WorkItemId: number; Title?: string | null }[];
  "@odata.nextLink"?: string;
}>("azure-devops", "azure-devops.analytics.work-items", { top: 1000 });
if (page["@odata.nextLink"]) {
  const next = await service.capability("azure-devops", "azure-devops.analytics.work-items", {
    top: 1000, cursor: page["@odata.nextLink"],
  });
  renderAnalytics(next);
}
```

Use native `service.fetch` for separately reviewed Analytics aggregates, snapshots, additional entities, XML `$metadata` or other documented API transport needs.
A custom reporting contract must preserve its own permissions, version, query cost and continuation boundaries.
This package does not fetch Azure Artifacts binaries, pipeline logs, repository contents or arbitrary resource URLs returned by another endpoint.
HTTP failures, 429, malformed/oversized JSON and invalid envelopes fail with normalized errors and no retry or service fallback.

## Verification

Six synthetic tests capture all eight operation routes, fixed organization/project boundaries, PAT/Bearer placement and Entra code-exchange/expiry mapping.
They cover continuation headers, WIQL-to-batch reads, partial-batch rejection, Analytics opaque cursor validation, changed/foreign links and one-request HTTP429 behavior.
No organization, PAT, user credentials, pipeline, release or live work item was accessed or changed.
These tests establish wire contracts and local validation, not deployed tenant consent, access levels, Analytics freshness or a private API's live response.

## Receive Azure DevOps Service Hooks over HTTP Basic

The azure-devops-events template is a separate inbound event definition for one explicit organization/project context.
It does not reuse the PAT, Entra OAuth connection or outbound API credential.
The definition uses authentication none for outbound requests; its incoming password is the existing sealed signingSecret field.
Set the audience, replace the account literal REPLACE_WITH_EXACT_ORGANIZATION_PROJECT with the exact context you intend to receive, and set a unique high-entropy inbound signingSecret before enabling deliveries.
The fixed public username defaults to tdas-hooks and is stored in webhook.verification as `{kind:"http-basic", username:"tdas-hooks"}`.
Passwords do not belong in verification options, template JSON, callback URLs, application source or discovery output.

In Azure DevOps Project settings > Service hooks, create a Web Hooks subscription for only the intended project and events.
Configure the service's public HTTPS callback `/v1/events/ingest/{definitionId}`, the same fixed Basic username and the sealed signingSecret as the Basic password.
Use a dedicated project-role principal for subscription administration as required by Azure DevOps; this package does not create or modify subscriptions.
Select Minimal resource details and disable message/detailed-message content where possible, then use the provider's Test action for a real setup check under operator authority.
No remote setup/test was performed by this implementation.
See [official webhook setup and HTTPS requirements](https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks?view=azure-devops).

Microsoft's [Web Hooks consumer contract](https://learn.microsoft.com/en-us/rest/api/azure/devops/hooks/consumers/list?view=azure-devops-rest-7.1) documents basicAuthUsername and confidential basicAuthPassword fields.
The generic httpHeaders field is documented as non-confidential, so do not put the password or a substitute secret there.
No provider HMAC signature contract is claimed or fabricated for Azure DevOps Service Hooks.
Basic authenticates possession of the shared password over TLS; it does not cryptographically sign the JSON body or prove an Azure organization identity independently of that secret.
The public service/TLS deployment boundary must be configured normally, and the service does not accept a query-string credential or unsigned fallback.

The verifier accepts exactly one canonical Base64 Basic Authorization value, with one space after the case-insensitive scheme.
It rejects missing, wrong, duplicate, malformed, noncanonical, comma-joined and whitespace-contaminated values.
The comparison hashes both full username/password byte sequences and compares fixed-size digests in constant time.
Use a random ASCII password suitable for the provider's configured password field; canonical UTF-8 credentials are the service-side representation.
The actual ingest HTTP route retains raw header pairs specifically so duplicate Authorization lines cannot disappear during Node header normalization.
No credential header value is copied to events, error messages, logs or discovery.
Basic event schemas also prohibit Authorization/proxy-Authorization selectors and unsigned handshake configuration.

The preset returns event type plus projected resource/event/project/collection IDs, status/state and creation time.
It omits messages, descriptions, raw work-item fields and log content.
The fixed account literal is a binding to the configured subscription/password, not an independent verification of arbitrary JSON project fields.
Use a unique secret per subscription context and check project/resource IDs before refreshing the corresponding report.
Normal outbound Azure DevOps authorization still controls any follow-up read; never fetch a payload-provided URL with the inbound secret.

The existing raw-body digest fallback supplies the event ID rather than trusting the payload's unsigned event identifier as a replay defense.
Byte-identical retries have the same ID, but the service does not maintain a durable duplicate ledger or enforce signed timestamps for Basic deliveries.
Anyone with the password can send or replay arbitrary JSON, and different JSON byte encodings produce different IDs.
Consumers should deduplicate as needed and treat an event as a signal to re-read current authorized data, not as a complete event-sourced record.
Redis/SSE fan-out is lossy, with possible-loss signaling and no historical replay.

`test/azure-devops-events.test.ts` verifies success, failure, malformed/duplicate headers, public-schema restrictions, log masking and a real local HTTP route.
The existing event-service integration suite also exercises sealed password storage, secret-free discovery, cross-replica projected fan-out and duplicate-header rejection through Postgres/Redis fixtures.
No external Azure DevOps organization, hook subscription, password or production event was accessed.
