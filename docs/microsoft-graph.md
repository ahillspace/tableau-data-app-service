# Microsoft Graph for Data Apps

The `microsoft-graph` template connects a delegated work/school account through a single Microsoft Entra tenant.
The package provides delegated reads for OneDrive metadata, Excel tables and rows, and SharePoint lists and items.
It also provides [Entra identity governance reporting](#microsoft-entra-identity-governance-reporting) for users, groups, sign-ins and audit events.
Graph documents that `/me/drive` can automatically provision a licensed user's missing OneDrive; account for this provider-side behavior when offering default-drive discovery.
The current connection's upstream access token remains the authority for each page.

## Tenant-specific OAuth setup

Register a confidential Web application for organizational accounts in the intended Microsoft Entra tenant and register the service's exact OAuth callback URI as a Web redirect, not a browser SPA redirect.
Set the application/client ID in the template and seal the client secret through the normal operator secret API.
Replace both reserved `https://identity.invalid` endpoints before saving:

| Setting | Replacement format |
| --- | --- |
| `authorizationEndpoint` | `https://login.microsoftonline.com/TENANT_UUID/oauth2/v2.0/authorize` |
| `tokenEndpoint` | `https://login.microsoftonline.com/TENANT_UUID/oauth2/v2.0/token` |

Use the same real directory UUID in both endpoints; do not replace it with `common`, `organizations` or `consumers` for this tenant-specific recipe.
The service implements authorization code with S256 PKCE, state, confidential form POST client authentication and standard token mapping.
It stores access/refresh tokens, maps `expires_in`, and renews an expiring access token using the configured tenant token endpoint.
A rejected `invalid_grant` requires reconnecting rather than silently acquiring another identity.
Follow Microsoft's [identity-platform authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).
The browser receives only the service session; it does not receive a Graph client secret or access token.

The API allowlist is exactly `https://graph.microsoft.com/v1.0`.
These are global-cloud Graph operations, not beta APIs or national-cloud equivalents.
National deployments use different identity/Graph endpoints and have API-specific availability; configure and verify a separate native definition instead of adding wildcard hosts.
This template selects organizational delegated accounts, not consumer Microsoft accounts or application-only client credentials.

Personal ownership is the default, so each viewer completes `service.connect(definitionId)` with their own organizational identity.
Shared ownership is possible when an operator deliberately authorizes a user and shares that delegated account with the definition's audience.
A shared connection is still delegated user access; it is not an application permission or a service-principal grant.
Graph permissions, tenant consent policies, the connected user's access and licensing still control every request.

## Select only the required delegated scopes

The template requests `offline_access` and `https://graph.microsoft.com/Files.Read` for the baseline file-discovery flow.
Add the exact Graph delegated scopes required by the selected operations and complete consent again when changing grants.
`offline_access` requests refresh capability; it does not grant access to files or sites.
No named operation requires or installs application permissions, directory writes or permission-management grants.

| Use | Delegated Graph permission | Official contract |
| --- | --- | --- |
| Default drive, file metadata and folder discovery | `Files.Read` | [Drive metadata](https://learn.microsoft.com/en-us/graph/api/drive-get?view=graph-rest-1.0), [file metadata](https://learn.microsoft.com/en-us/graph/api/driveitem-get?view=graph-rest-1.0), [folder children](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0) |
| Workbook table discovery | `Files.Read` in the current method reference for organizational delegated access | [Workbook tables](https://learn.microsoft.com/en-us/graph/api/workbook-list-tables?view=graph-rest-1.0) |
| Table row values | `Files.ReadWrite`, even though this package performs a GET | [Table rows](https://learn.microsoft.com/en-us/graph/api/table-list-rows?view=graph-rest-1.0) |
| SharePoint lists and item fields | `Sites.Read.All` | [Site lists](https://learn.microsoft.com/en-us/graph/api/list-list?view=graph-rest-1.0), [list items](https://learn.microsoft.com/en-us/graph/api/listitem-list?view=graph-rest-1.0) |

Use fully qualified scope names in this template, such as `https://graph.microsoft.com/Files.ReadWrite` or `https://graph.microsoft.com/Sites.Read.All`.
Higher-privilege scopes can satisfy some methods but should not be requested solely to avoid identifying the needed grant.
Permission consent never creates access to a workbook or site the connected user cannot access.
SharePoint Embedded and other specialized storage can require additional container authorization and are outside this recipe.

### Excel and personal-account limits

Use an accessible `.xlsx` workbook and a real Excel table inside it; a worksheet range is not automatically a table.
The [Excel overview](https://learn.microsoft.com/en-us/graph/excel-concept-overview) documents Office Open XML workbook support; `.xls` is unsupported.
This package's tested contract is organizational delegated access to business storage, not personal OneDrive parity.
The current workbook-table discovery reference marks personal Microsoft accounts and application permissions unsupported.
The row-list reference separately lists delegated personal accounts with `Files.ReadWrite`; that individual permission row does not establish that this whole table-discovery workflow works for a consumer account.
The package does not use app-only credentials for Excel or claim consumer workbook acceptance without a verified end-to-end flow.

Named workbook reads do not create a session or use `Workbook-Session-Id`.
Use native APIs and Microsoft's session guidance when the application requires session persistence or other workbook operations.
An Excel processing error is not permission to retry automatically or change the workbook.

## Attach operations

Attach only the operations needed by the Data App, with `contractMajor: 1`, `enabled: true` and `options: {}`.
For example, apply the following map using `tdas definitions update graph-work operations.json`:

```json
{
  "operations": {
    "microsoft-graph.drive.get-self": { "contractMajor": 1, "enabled": true, "options": {} },
    "microsoft-graph.files.children": { "contractMajor": 1, "enabled": true, "options": {} },
    "microsoft-graph.files.get": { "contractMajor": 1, "enabled": true, "options": {} },
    "microsoft-graph.excel.tables.list": { "contractMajor": 1, "enabled": true, "options": {} },
    "microsoft-graph.excel.rows.list": { "contractMajor": 1, "enabled": true, "options": {} }
  }
}
```

Preserve other enabled entries when replacing an existing operation map.
The package requires authorization-code authentication and the fixed v1.0 API host; application-only definitions are not compatible.

| Operation | Input | Result |
| --- | --- | --- |
| `microsoft-graph.drive.get-self` | Empty object. | The connected user's default drive ID, type and optional name. |
| `microsoft-graph.files.children` | `driveId`, optional folder `itemId` (default `root`), `top`, optional `cursor`. | One page of safe file/folder metadata and a nullable cursor. |
| `microsoft-graph.files.get` | `driveId`, `itemId`. | Safe metadata for one item. |
| `microsoft-graph.excel.tables.list` | `driveId`, workbook `itemId`, `top`, optional `cursor`. | Table IDs/names and optional header/total flags, plus a nullable cursor. |
| `microsoft-graph.excel.rows.list` | `driveId`, workbook `itemId`, `tableId`, `top`, optional `cursor`. | Row indices and JSON value matrices, plus a nullable cursor. |
| `microsoft-graph.sharepoint.lists` | `siteId`, `top`, optional `cursor`. | List IDs/display names and a nullable cursor. |
| `microsoft-graph.sharepoint.items` | `siteId`, `listId`, `top`, optional `cursor`. | Item IDs and expanded field values, plus a nullable cursor. |

`top` defaults to 100 and the named contract accepts 1-200.
This is the requested page size, not a guarantee that Graph returns exactly that many records or honors a universal page-size limit.
Obtain SharePoint site IDs from your app's configured site selection or a separately authorized native site lookup.
The package does not enumerate a directory or broaden site consent to find them.

## Discover a workbook and read its table

With the relevant operations attached and scopes consented:

```ts
const definition = "graph-work";
const drive = await service.capability<{ id: string; driveType: string }>(
  definition, "microsoft-graph.drive.get-self", {},
);
const files = await service.capability<{
  value: { id: string; name: string }[]; cursor: string | null;
}>(definition, "microsoft-graph.files.children", { driveId: drive.id, itemId: "root", top: 100 });
// Let the viewer choose an accessible .xlsx item, then use its ID.
const tables = await service.capability<{
  value: { id: string; name: string }[]; cursor: string | null;
}>(definition, "microsoft-graph.excel.tables.list", {
  driveId: drive.id, itemId: selectedWorkbookId, top: 100,
});
const rows = await service.capability<{
  value: { index: number; values: unknown[][] }[]; cursor: string | null;
}>(definition, "microsoft-graph.excel.rows.list", {
  driveId: drive.id, itemId: selectedWorkbookId, tableId: selectedTableId, top: 100,
});
```

The package does not silently download an `.xlsx` file and parse it as a spreadsheet when the workbook API rejects it.
It returns provider errors through the shared error contract and leaves alternative file processing to the app.

## Pagination and resource boundaries

List operations return `{ value, cursor }`; `cursor` is null when Graph supplies no `@odata.nextLink`.
Pass a returned non-null cursor to the same operation with the same definition, resource IDs and `top` value.
Do not manufacture a token, move it between users/connections, or treat a short/empty value array as the end when a cursor remains.
Each continuation is reauthorized through the currently selected definition's connection.
A cursor is not an independent credential or a cryptographically caller-bound TDAS token.
The current Graph access token, including its user/tenant permissions, remains the upstream authority.

The package validates each returned and submitted cursor against the exact `https://graph.microsoft.com` origin, `/v1.0` version and original operation resource path.
The original projection, expansion and page-size parameters must remain unchanged; only the provider's opaque `$skiptoken` or numeric `$skip` continuation can vary.
Unknown or duplicate query parameters, fragments, another resource, another origin and beta paths fail explicitly.
The package validates a returned link before exposing it and never follows any link automatically.
Empty cursors and immediate repeats of the current paging token fail explicitly.
These failures prevent restarting or repeating a page.
Numeric offsets compare by value, so leading zeros cannot disguise a repeated offset.
Opaque tokens and forwarded URL bytes remain unchanged.
Its cursor shape is deliberately narrower than arbitrary Graph next links; unsupported paging shapes require an explicitly reviewed native request.
See [Microsoft Graph paging](https://learn.microsoft.com/en-us/graph/paging).

## Metadata safety and native alternatives

Named file operations request a fixed field projection and validate/strip responses to IDs, names, sizes, timestamps, MIME/folder metadata and limited parent IDs.
They do not return `@microsoft.graph.downloadUrl`, thumbnail objects, preview URLs or arbitrary extra drive-item properties, even if Graph supplies them.
List and workbook outputs also use explicit schemas rather than forwarding an unbounded metadata surface.
SharePoint `fields` and Excel `values` remain the requested business data; the package does not rewrite user-entered cell values or links.

File bytes, previews, upload sessions, workbook sessions, calendar views, Teams data and other special transports remain native API features.
For example, a native calendar request requires the appropriate delegated calendar permission and a validated time range:

```ts
const query = new URLSearchParams({
  startDateTime: "2026-11-01T00:00:00Z", endDateTime: "2026-12-01T00:00:00Z",
});
const response = await service.fetch("graph-work", `/me/calendarView?${query}`, {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Microsoft Graph HTTP ${response.status}`);
const calendarPage = await response.json();
```

Consent `https://graph.microsoft.com/Calendars.ReadBasic` for basic calendar access, or the documented higher permission when needed.
Check the [calendarView permission contract](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0) and consent the needed calendar scope before using that example.
Native routing preserves the provider's status/body and uses manual redirect handling.
The [file content endpoint](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0) commonly returns a redirect to a preauthenticated download authority.
This package supplies no helper to return that authority, follow it, persist it or send a service/Graph credential to its destination.
Do not widen the definition to arbitrary returned hosts or treat a preauthenticated download URL like ordinary metadata.

## Errors and verification

Named operations use the shared 8 MiB decoded JSON bound, reject malformed envelopes and normalize HTTP errors without copying arbitrary provider diagnostics.
A 429 becomes `provider-rate-limited` with valid whole-seconds `Retry-After` retained; no read is retried automatically.
Unsupported or hostile continuation links fail explicitly instead of silently stopping at an incomplete result.
Provider permission, licensing, workbook processing, Conditional Access and consent errors remain failures for the app to handle.

`node --test test/microsoft-graph.test.ts` verifies template validation, delegated-only binding, seven captured GET contracts, removal of download/thumbnail/preview authority, Excel values, SharePoint fields, opaque pagination with fixed context, hostile cursors, errors and no retries.
Synthetic tests exercise the real OAuth token-request/mapping functions for tenant-specific form code exchange, code verifier, expiry and replacement refresh tokens.
They do not establish live Entra consent, Microsoft licensing, workbook availability, personal-account support, Graph paging acceptance or a deployed tenant's access policies.
No real secret, private Microsoft account or live Graph request was used.

## Microsoft Entra identity governance reporting

Six additional operations use Graph v1.0 and accept either delegated authorization-code or app-only client-credentials connections:

| Operation | Result | Read permission |
| --- | --- | --- |
| `microsoft-graph.entra.users.list` | Projected directory user page | `User.Read.All` for selected governance fields |
| `microsoft-graph.entra.users.count` | Provider directory user count | `User.ReadBasic.All` delegated or `User.Read.All` application |
| `microsoft-graph.entra.groups.list` | Projected directory group page | `GroupMember.Read.All` delegated/application |
| `microsoft-graph.entra.groups.count` | Provider directory group count | `GroupMember.Read.All` delegated/application |
| `microsoft-graph.entra.sign-ins.list` | Bounded sign-in event page with normalized outcome | `AuditLog.Read.All` delegated/application |
| `microsoft-graph.entra.directory-audits.list` | Bounded directory audit event page | `AuditLog.Read.All` delegated/application |

These reporting operations do not broaden Excel's delegated-only contract.
Permissions must be explicitly configured and consented before installation; none are added automatically.
For delegated logs, use an eligible work/school account with a supported Entra role, such as Reports Reader or Security Reader.
Personal Microsoft accounts are unsupported for directory reporting.
Use [Microsoft's sign-in permission/role requirements](https://learn.microsoft.com/en-us/graph/api/signin-list?view=graph-rest-1.0) and [directory audit requirements](https://learn.microsoft.com/en-us/graph/api/directoryaudit-list?view=graph-rest-1.0) to check access.
Sign-in log download requires Entra ID P1 or P2, and only events inside the tenant's retention period are available.
The v1.0 sign-in listing contract describes interactive sign-ins and successful federated sign-ins; this package does not claim complete service-principal, managed-identity or non-interactive coverage.
No additional policy-read permission is requested to expose Conditional Access policy detail.

### Single-tenant app-only setup

The dedicated `microsoft-entra-reporting` catalog template uses shared ownership, bearer placement and `client_credentials`.
Replace `YOUR_TENANT_ID` with the intended directory's literal tenant UUID in `https://login.microsoftonline.com/YOUR_TENANT_ID/oauth2/v2.0/token`.
Set the application client ID and seal its `clientSecret` through the normal write-only operator credential setup.
Follow [Microsoft's app-only access procedure](https://learn.microsoft.com/en-us/graph/auth-v2-service): configure only the necessary Microsoft Graph **application** read permissions, obtain explicit administrator consent, and request `https://graph.microsoft.com/.default`.
`.default` selects preconsented application permissions; it does not independently grant directory or log access.
The client secret is sent only to the configured token endpoint, never returned to viewers or accepted as operation input.
Access-token expiry uses `expires_in`; client credentials reacquires tokens instead of using a refresh grant.

For delegated setup, retain authorization code with PKCE and use the same literal tenant UUID in both authorize and token endpoints, with the appropriate delegated scopes instead of application permission names.
Do not use `/common`, `/organizations`, an arbitrary tenant supplied by a viewer, or a tenant inferred from the first directory row.
Graph's global resource origin does not accept an Xero-style tenant-routing header.
The tenant boundary is the operator's explicitly configured tenant-specific OAuth grant and connection binding; the operation does not independently inspect or validate an access token's issuer.
No caller tenant selector exists.
This implementation targets `https://graph.microsoft.com/v1.0` only, not national-cloud authorities or beta APIs.

### Bounded fields, metrics and continuation

[User listing](https://learn.microsoft.com/en-us/graph/api/user-list?view=graph-rest-1.0) and [group listing](https://learn.microsoft.com/en-us/graph/api/group-list?view=graph-rest-1.0) use fixed `$select` projections and pages of 1 to 999 objects.
Users retain IDs, display names, enabled status, user type, creation time, department and title when available.
Groups retain IDs, names, creation time, group types, security/mail enablement and visibility when available.
Email/login/contact details, password profiles, recovery/factor data, custom attributes, membership expansion and credential fields are omitted.
The counts request JSON collection envelopes with `$count=true`, `$select=id`, `$top=1` and `ConsistencyLevel: eventual`, and return the provider's `@odata.count` rather than a page length.
Directory replication/index delays apply, and these counts are not transactional snapshots or daily historical aggregates.
Azure AD B2C does not support these `$count` queries.
Dynamic distribution groups are outside Graph's group listing.

Both log operations require an ordered explicit `since`/`until` range, send documented timestamp filters, and cap requested pages at 999 events.
Sign-ins preserve numeric status error codes and normalize zero to `success` and nonzero to `failure`.
A nonzero code can describe interruption or additional authentication requirements; `failure` does not assert a policy block or terminal account failure.
No IP, device details, authentication methods/factors, free-form reasons, applied policies, addresses or session identifiers appear in named sign-in output.
Audit output preserves event IDs, time, category/activity/service/type/result and actor/target IDs.
It omits modified property values, additional details, free-form result reasons and actor/target addresses.
Compute dashboard metrics over all requested pages and label event counts separately from distinct users or sessions.

Continue using the returned opaque `cursor` with unchanged operation inputs and the same connection.
A cursor can only retain the exact origin, v1.0 path, projection, page size and filters, plus a nonempty `$skiptoken`.
Foreign links, altered filters, unknown query keys, duplicate parameters and repeated identical continuation links fail explicitly.
No response URL is used as an unrestricted outbound destination, and there is no automatic pagination or retry.
The shared 8 MiB JSON limit and rate/error handling above apply to reporting as well.

`node --test test/microsoft-graph-identity.test.ts test/microsoft-graph.test.ts` verifies app-only template discovery, delegated isolation, six reporting requests, provider counts, privacy projection, sign-in outcomes, bounded audit windows, continuation, permission/throttle failures and a synthetic tenant-specific client-credentials token exchange.
No live tenant consent, role assignment, licence entitlement, retention coverage or account data was tested.
