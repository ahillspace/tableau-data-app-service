# Power BI Service REST

The `powerbi` template connects an organizational user to the commercial Power BI Service REST API.
The `powerbi` package provides seven named operations for workspaces, report/dashboard metadata, semantic models, refresh history and one DAX query.
These are Power BI `v1.0/myorg` APIs, not the separate Fabric REST API, Microsoft Graph, XMLA or Power BI embedding authentication.
Each invocation makes one upstream request with no automatic retry, refresh trigger, token generation or URL traversal.

## Tenant-specific delegated OAuth

Register a confidential Web app for the intended Microsoft Entra organizational tenant and register the service's exact OAuth callback URI as a Web redirect.
Set its application/client ID and seal the client secret through the normal definition secret API.
Replace the reserved `https://identity.invalid` authorization/token URLs before saving:

| Setting | Real endpoint format |
| --- | --- |
| `authorizationEndpoint` | `https://login.microsoftonline.com/TENANT_UUID/oauth2/v2.0/authorize` |
| `tokenEndpoint` | `https://login.microsoftonline.com/TENANT_UUID/oauth2/v2.0/token` |

Use the same real directory UUID in both endpoints.
Do not substitute `common`, `consumers` or an unrelated tenant for this tenant-specific setup.
The service handles state, S256 PKCE, form client-secret authentication, standard expiry and replacement refresh-token mapping through its existing [Microsoft identity-platform authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) primitives.
An invalid/expired refresh grant requires reconnecting rather than silently changing identities.
The browser Data App receives the service session, not Power BI credentials.

The fixed API allowlist is `https://api.powerbi.com/v1.0/myorg`.
Power BI resource scope names use **`https://analysis.windows.net/powerbi/api`**, not `https://graph.microsoft.com`.
An access token issued for Graph is not a Power BI token.
Microsoft documents the [Power BI resource URI and scope setup](https://learn.microsoft.com/power-bi/developer/mcp/remote-mcp-server-external-clients) and [resource-qualified scopes](https://learn.microsoft.com/en-us/entra/architecture/authorize-applications-resources-workloads).
This recipe targets organizational delegated access in the global commercial cloud.
Consumer accounts, service principals, service-principal profiles and national-cloud endpoint/resource variants are not implemented by this package.

Personal ownership is the default, so each viewer authorizes their own organizational identity with `service.connect(definitionId)`.
A shared definition is possible when an operator deliberately authorizes one user and chooses its audience.
Shared access is still that user's delegated authority, not an app-only permission or a per-viewer Power BI identity.
The upstream token, tenant policy, licenses, workspace/artifact access and semantic-model permissions remain authoritative.
The service grants no Power BI role, Build permission or row-level-security entitlement.
Model security, including RLS where applicable to that caller, follows Power BI's own effective permission rules.

## Required scopes and permissions

The template requests `offline_access` and `https://analysis.windows.net/powerbi/api/Workspace.Read.All` as a discovery baseline.
Add only the Power BI delegated grants needed by the selected operations, then complete consent again when the grant changes.
For example, report reads use `https://analysis.windows.net/powerbi/api/Report.Read.All`.
`offline_access` requests refresh capability; it does not grant workspace or model access.

| Operation family | Read scope | Additional access requirements |
| --- | --- | --- |
| Workspace discovery | `Workspace.Read.All` | Only workspaces available to the connected user; permission changes can take time to propagate. |
| Reports | `Report.Read.All` | Access to the configured workspace/reports. |
| Dashboards and tiles | `Dashboard.Read.All` | Access to the configured workspace/dashboard; this is metadata, not embedded rendering. |
| Semantic-model discovery | `Dataset.Read.All` | The API returns a subset of dataset metadata based on the caller's permissions. |
| Refresh history | `Dataset.Read.All` | Microsoft explicitly requires **Write permission on the dataset**, even though this is a GET and a read OAuth scope can satisfy the API scope requirement. |
| DAX Execute Queries | `Dataset.Read.All` | Dataset Read **and Build** permissions, supported model type, plus the tenant's **Dataset Execute Queries REST API** setting under Integration settings. |

The documented ReadWrite alternatives are not all-required additional scopes; this package requests no write scope solely to make a metadata read work.
Read scopes also do not replace the resource permissions listed above.
The package never enables a tenant setting, edits workspace membership or grants Read/Build/Write access.
A service-principal enablement toggle does not turn this delegated-only package into an app-only integration.
See the method references below for current API-specific availability and licensing/permission limits.

## Fixed workspace bindings

`powerbi.workspaces.list` uses `options: {}` and supports bounded `top`/`skip` input.
All other named operations require a UUID `options.workspaceId` fixed by the operator when attaching the binding.
They construct `/groups/WORKSPACE_ID/...` paths; a request cannot supply a different workspace, arbitrary URL or continuation destination.
The current caller must still be allowed to access each requested report/dashboard/model in that workspace.
A report can reference a model in another workspace; its `datasetId` is not authority to query that other workspace through the existing binding.
Choose the correct workspace in another explicitly configured binding/definition when needed.

For example, save this map and apply `tdas definitions update powerbi-work operations.json` after selecting the real workspace UUID:

```json
{
  "operations": {
    "powerbi.workspaces.list": { "contractMajor": 1, "enabled": true, "options": {} },
    "powerbi.reports.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "workspaceId": "12345678-1234-4234-8234-123456789abc" }
    },
    "powerbi.datasets.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "workspaceId": "12345678-1234-4234-8234-123456789abc" }
    }
  }
}
```

Preserve existing enabled entries when replacing an operation map.
Binding workspace context narrows these named paths, but the definition's API-host policy remains the boundary for arbitrary native traffic.

| Named operation | Request/result | Official contract |
| --- | --- | --- |
| `powerbi.workspaces.list` | GET `/groups` with `$top`/`$skip`; returns IDs/names and available read-only/capacity flags. | [Get Groups](https://learn.microsoft.com/en-us/rest/api/power-bi/groups/get-groups) |
| `powerbi.reports.list` | GET the bound workspace's reports; returns IDs/names, optional dataset ID and report type. | [Reports in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/reports/get-reports-in-group) |
| `powerbi.dashboards.list` | GET dashboard IDs/display names and optional read-only flag. | [Dashboards in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/dashboards/get-dashboards-in-group) |
| `powerbi.dashboards.tiles` | GET one exact `dashboardId`'s tile metadata. | [Tiles in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/dashboards/get-tiles-in-group) |
| `powerbi.datasets.list` | GET model IDs/names and available refreshability/gateway flags. | [Datasets in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/datasets/get-datasets-in-group) |
| `powerbi.datasets.refresh-history` | GET one `datasetId`'s history with bounded `$top` (default 20, named max 60). | [Refresh History in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/datasets/get-refresh-history-in-group) |
| `powerbi.datasets.execute-queries` | POST one DAX query for a `datasetId` inside the binding workspace. | [Execute Queries in Group](https://learn.microsoft.com/en-us/rest/api/power-bi/datasets/execute-queries-in-group) |

Reports with no dataset, such as paginated RDL reports, do not receive a fabricated dataset ID.
Tile titles can differ from the source visual's title according to the dashboard contract.
Refresh history is provider-retained history, excludes OneDrive refresh history and does not trigger a refresh or guarantee model freshness.
Named projections omit embed URLs/data/tokens, export/download URLs, configured-by identities and arbitrary service-exception diagnostics.
The package does not provide an embed-token or signed-export helper.

## Listing and pagination

Workspace input `top` defaults to 100 (named range 1-1000) and `skip` defaults to zero.
Use the documented offset parameters to request another workspace slice; there is no invented `nextLink` cursor or automatic complete-workspace crawl.
The other selected metadata APIs return their documented `value` arrays and expose no generic cursor in these named contracts.
A `$top` refresh-history request is a bounded history request, not pagination over an unlimited audit log.
Large responses that exceed the service's decoded JSON bound fail explicitly rather than being silently cut into a fabricated page.

```ts
const workspaces = await service.capability<{ value: { id: string; name: string }[] }>(
  "powerbi-work", "powerbi.workspaces.list", { top: 100, skip: 0 },
);
const reports = await service.capability("powerbi-work", "powerbi.reports.list", {});
```

Workspace discovery permissions can be stale briefly after changes; the app should handle denied/missing artifacts without widening grants automatically.
No returned URI or report/model association changes the operation's workspace context.

## Execute one bounded DAX query

Attach `powerbi.datasets.execute-queries` with the intended workspace UUID and consent the Dataset read grant before using it.
The operation sends a single `queries` entry and `serializerSettings.includeNulls`; it does not accept `impersonatedUserName`, another workspace, an XMLA request or a refresh action.
A single DAX request can still be expensive; choose a bounded query at the source, such as an aggregate or carefully constructed `TOPN`, instead of expecting local projection to reduce model computation.

```ts
const result = await service.capability<{
  outcome: "success" | "partial" | "error";
  datasetId: string;
  results: { tables: { rows: Record<string, unknown>[] }[] }[];
  errors: { code: string; scope: string; resultIndex?: number; tableIndex?: number }[];
  limits: { returnedRows: number; returnedValues: number; truncated: boolean };
}>("powerbi-work", "powerbi.datasets.execute-queries", {
  datasetId: selectedDatasetId,
  dax: 'EVALUATE ROW("ReportMetric", 42)',
  includeNulls: true,
  rowLimit: 1000, valueLimit: 10000,
});
if (result.outcome === "error") throw new Error("Power BI query returned an error");
// Display available rows together with partial/error/limit state.
const rows = result.results.flatMap(query => query.tables.flatMap(table => table.rows));
```

Power BI's [Execute Queries limits](https://learn.microsoft.com/en-us/rest/api/power-bi/datasets/execute-queries) include one query and one table request, 100,000 rows or 1,000,000 values (whichever binds first), 15 MB of data and a per-user query-rate limit.
Only DAX is supported by that API; MDX, INFO functions and DMV queries are not supported.
Azure Analysis Services-hosted datasets and the documented live-connection model types are unsupported.
The package does not bypass these limits or parse/rewrite arbitrary DAX to prove the source query returns one table.
Model/tenant policy and the provider validate it.

The named `rowLimit` range is 1-100,000 (default 1,000) and `valueLimit` is 1-1,000,000 (default 10,000).
These are **local output-projection limits**, applied to complete rows in response order after the bounded response is decoded.
They do not alter the upstream DAX, limit its cost/bytes or implement pagination.
When either local bound would be exceeded, the package keeps the prior complete-row prefix, marks `limits.truncated` and adds `TDAS_RESULT_LIMIT` to errors.
The shared reader's 8 MiB decoded JSON bound is smaller than Power BI's 15 MB result ceiling; query smaller results when that service bound is exceeded.
There is no cursor for resuming an Execute Queries result.

Power BI can return HTTP 200 with limited rows and errors at response, query-result or table level.
The named result retains valid rows, dataset identity, available information-protection label, error codes/locations and explicit `success`/`partial`/`error` outcome.
A valid empty table with no errors is success; an error with no retained rows is error, not a successful empty result.
Provider diagnostics are normalized without reflecting arbitrary DAX/model text.
`limits.truncated: false` means only that the service did not drop rows locally; a provider-reported error still prevents treating the result as complete.
Respect the returned information-protection label in the app's handling/sharing flow.
The service does not remove a label to imply data is unrestricted.

## Native alternatives and verification

Use the existing native SDK for other appropriately authorized REST contracts or My workspace endpoints, for example:

```ts
const response = await service.fetch("powerbi-work", "/datasets", {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Power BI HTTP ${response.status}`);
const myWorkspaceModels = await response.json();
```

Native responses preserve provider status/body and manual redirect handling; they do not receive the named metadata projections or local DAX limits.
Native DAX callers must inspect HTTP-200 nested errors themselves.
This package does not implement the newer `executeDaxQueries` record-batch transport, token generation, report export or embedded rendering.
Use those interfaces only with their own supported protocol, permissions and handling of any credential-bearing results.

Named operations normalize HTTP failures/429 through the shared helper, retain valid whole-seconds `Retry-After`, reject malformed successes and never retry.
`node --test test/powerbi.test.ts` verifies the correct resource/scopes and delegated-only binding, fixed workspace paths, six metadata reads, stripped embed/result authorities, one DAX request without impersonation, rows/labels, HTTP-200 nested errors, complete-row local truncation, empty results, HTTP/429 failures and no retries.
Synthetic tests exercise the real Microsoft token request/mapping functions for tenant-specific code-verifier forwarding, expiry and rotating refresh credentials.
These tests do not establish live tenant settings, licensing, consent, Read/Build/Write permissions, RLS behavior, model compatibility, source-query completeness or deployed service access.
No real tenant credential, Power BI action or live query was used.
