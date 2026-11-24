# Microsoft Graph for Data Apps

The `microsoft-graph` template connects a delegated work/school account through a single Microsoft Entra tenant.
The `microsoft-graph` package provides seven read operations for OneDrive metadata, Excel tables/rows and SharePoint lists/items.
Each invocation sends one GET request and contains no permission, directory or workbook-write operation.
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
