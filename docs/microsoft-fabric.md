# Microsoft Fabric inventory reporting

`microsoftFabricProvider` supplies five metadata reads at the fixed commercial base `https://api.fabric.microsoft.com/v1`.
The `microsoft-fabric` preset uses shared-only, single-tenant Microsoft Entra client credentials with `client_secret_post` and the Fabric `https://api.fabric.microsoft.com/.default` resource scope.
Replace `YOUR_TENANT_ID` with the exact directory tenant ID and configure the application's client ID; enter its client secret through the sealed machine credential form.
No tenant discovery, multi-tenant `/common` authority or managed-identity token acquisition is implemented by this preset.
Enable the Fabric tenant setting for service principals to use/call Fabric public APIs for the intended security group, and grant the principal Viewer or higher in the approved workspace.
Token issuance alone does not grant workspace access or make unsupported item APIs available.
The selected inventory endpoints explicitly document service-principal support and Viewer access.
This is neither the Power BI REST API nor Fabric admin-wide inventory, and those permissions/audiences are not interchangeable.

Bind a fixed `workspaceId` UUID in every operation.
Optionally bind `rootFolderId` for item/lakehouse lists and `itemType` for the core item list.
For `lakehouses.get`, bind the exact `lakehouseId` as well.
Caller input cannot replace those IDs or the API origin.
The helper never returns or follows OneLake, workspace-specific or continuation URL destinations.

- `microsoft-fabric.workspaces.list`: one principal-visible workspace page, projected and filtered to the approved workspace ID, with native continuation token and `scannedCount` before filtering.
- `microsoft-fabric.workspaces.get`: metadata for the approved workspace, without endpoints or descriptions.
- `microsoft-fabric.items.list`: one recursive inventory page under the approved workspace/folder, optionally restricted to the configured item type.
- `microsoft-fabric.lakehouses.list`: one recursive lakehouse page in the approved workspace/folder.
- `microsoft-fabric.lakehouses.get`: one approved lakehouse's identity/type and narrow SQL endpoint provisioning ID/status, without connection strings or storage paths.

All lists return one bounded native page and optional opaque `continuationToken`; callers explicitly submit that token for another page.
The APIs do not expose a documented page-size input here, so the helper imposes a local 1,000-item page ceiling and fails above it rather than inventing provider pagination controls.
A filtered workspace page can be empty while another native page remains, so follow its token rather than treating an empty approved set as completion.
UUID identity checks ignore hexadecimal letter case, while returned identifiers and continuation tokens retain their original text.
Repeated tokens, mismatched item workspace/type and wrong detail identities fail explicitly.
Native HTTP/429 errors use the shared bounded reader and retry hint without automatic replay.
No lakehouse table contents, notebook definitions, SQL execution, job starts, refresh, capacity assignment or permission mutation is exposed.
Native definition routes and audiences remain separate authority controls and can permit broader provider access if configured broadly.

Microsoft documents delegated `Workspace.Read.All` for workspace/list reads, while the lakehouse detail route requires `Lakehouse.Read.All` or `Item.Read.All` (or their read/write counterparts) and item read permission.
This package ships only the explicitly requested shared service-principal connection; those delegated scope names are not application permission grants.
A delegated token does not turn application `.default` into a user scope; a future personal definition would require an explicit delegated consent configuration rather than relabeling this preset.
Service-principal tenant settings and workspace role membership remain administrative prerequisites, not actions this package performs.

Sources: [identity support and tenant setting](https://learn.microsoft.com/en-us/rest/api/fabric/articles/identity-support), [service-principal Fabric scope](https://learn.microsoft.com/en-us/fabric/data-engineering/api-graphql-service-principal), [list workspaces](https://learn.microsoft.com/en-us/rest/api/fabric/core/workspaces/list-workspaces), [get workspace](https://learn.microsoft.com/en-us/rest/api/fabric/core/workspaces/get-workspace), [list items](https://learn.microsoft.com/en-us/rest/api/fabric/core/items/list-items), [list lakehouses](https://learn.microsoft.com/en-us/rest/api/fabric/lakehouse/items/list-lakehouses), and [get lakehouse](https://learn.microsoft.com/en-us/rest/api/fabric/lakehouse/items/get-lakehouse).
Synthetic routes, metadata projections, continuation/identity errors and template checks are in `test/microsoft-fabric.test.ts`.
No real tenant, Fabric capacity, storage endpoint or query was accessed.
