# Smartsheet data operations

`smartsheetProvider` exports 13 opt-in read operations from `src/extensions/smartsheet/operations.ts`.
Install the package and explicitly bind selected operations to a compatible sealed definition and connection.

Use `smartsheet` for US, `smartsheet-eu` for Europe or `smartsheet-au` for Australia API access tokens.
Set the installed operation's `region` option to `us`, `eu` or `au` to match the definition's single fixed API origin.
The origin is selected from a fixed enumeration; callers cannot supply a host or credential.
Regional tokens are separate credentials and must belong to the selected region.
The upstream router rejects a request if the selected origin is absent from the definition.
Discovery checks authentication compatibility but does not verify that the regional option matches the definition.
API access requires a supported Smartsheet plan and existing resource permissions.
API tokens inherit the user's permissions; read-only named operations do not reduce a token's underlying authority.
SmartsheetGov is outside this package's verified origins.

`smartsheet-oauth` supports US authorization-code OAuth with `READ_SHEETS`, form-encoded `client_secret_post`, expiring access tokens and replacement refresh tokens.
Register a Smartsheet developer application and supply its client ID and sealed client secret through normal TDAS setup.
The official protocol permits ordinary client-secret exchange; its optional proprietary hash exchange is unnecessary.
Smartsheet documents access-token expiry of approximately seven days.
TDAS serializes connection refresh and stores replacements; an interrupted exchange whose replacement token is lost can require reauthorization.
No automatic regional OAuth conversion, token introspection or remote revocation is installed.

| Operations | Result |
| --- | --- |
| `sheets.list` | Accessible sheet inventory, optional `modifiedSince` |
| `sheets.get`, `sheets.version` | Sheet columns/rows or lightweight current version |
| `rows.get`, `columns.list`, `columns.get` | Sheet row cells and column definitions |
| `reports.list`, `reports.get` | Report inventory and bounded report row pages |
| `workspaces.list`, `workspaces.get`, `workspaces.children` | Workspace metadata and marker-paged children |
| `folders.get`, `folders.children` | Folder metadata and marker-paged children |

All names have the `smartsheet.` prefix.
IDs are decimal strings at input and exact safe integers in native JSON outputs; unsafe integers fail rather than silently identify another resource.
Results project identities, names, access/version/date fields, typed columns and ordered row/cell values.
Report virtual column IDs and originating row sheet IDs remain available for joins.
`value`, `displayValue`, `formula` and structured `objectValue` remain distinct; empty cells can omit value and false/zero remain values.
Sheet reads request object values at level 2; report reads request level 3.
Business cell objects and hyperlinks remain business data, never transport destinations.
Unrequested attachments, download links, sharing, ownership/contact metadata and arbitrary top-level provider fields are omitted.
Smartsheet can truncate cell values above 4000 characters, so these results are not a lossless archival export.

Classic page inputs default to page 1 and 100 entries and are locally bounded to 1000 entries.
Inventory/column envelopes retain native `pageNumber`, `pageSize`, `totalPages` and `totalCount`, with derived `nextPage` when available.
The derivation uses the returned page because Smartsheet returns the last page when the requested page exceeds the total.
Sheet/report rows use explicit caller-controlled page inputs and retain `totalRowCount`; they do not manufacture a complete-sheet flag or a next-page cursor.
Workspace/folder pages instead retain opaque `lastKey`, including on an empty page that still has more data.
Pass that marker back unchanged to the same operation, region, resource and filters; `maxItems` is 100-1000 in multiples of 100.
No operation exposes unbounded `includeAll` or walks pages automatically.
Changes during pagination can alter the result; there is no snapshot isolation or cross-page transaction.

For incremental sheet polling, read `sheets.version`, then use `sheets.get` with `ifVersionAfter`.
When Smartsheet returns only the unchanged version, the result explicitly sets `unchanged: true` and does not pretend rows were fetched.
`rowsModifiedSince`, `rowIds` and `columnIds` deliberately restrict the result and do not imply full coverage.
Modified-since filters are not a deletion feed, CDC protocol or guarantee of an atomic sheet snapshot.
Save the full-resource version and reconcile deletions independently when completeness matters.

Responses are bounded to 8 MiB, with malformed or oversized results rejected.
Provider errors preserve HTTP permission/not-found semantics through `smartsheet-http-error` without returning provider body text.
A 429 returns `smartsheet-rate-limited` with a 60-second minimum wait hint, following Smartsheet's documented guidance.
Most supported reads count toward 300 requests per minute per token, shared across clients.
The package never retries or replays requests, including throttled reads.
No cell writes, sheet lifecycle changes, attachments, exports, webhooks, user administration or external calls are installed.

Evidence: [official OpenAPI bundle](https://developers.smartsheet.com/_bundle/api/smartsheet/openapi.yaml), [authentication](https://developers.smartsheet.com/api/smartsheet/guides/basics/authentication), [OAuth](https://developers.smartsheet.com/api/smartsheet/guides/advanced-topics/oauth), [pagination](https://developers.smartsheet.com/api/smartsheet/guides/basics/pagination), [Get sheet](https://developers.smartsheet.com/api/smartsheet/openapi/sheets/get-sheet), and [scalability and rate limits](https://developers.smartsheet.com/api/smartsheet/guides/advanced-topics/scalability-options).
The focused synthetic suite validates template/descriptor installation, regional wire requests, cell fidelity, abbreviated versions, classic/marker pagination, report identities and bounded failure paths.
No authenticated provider call or live sheet was used for verification.
