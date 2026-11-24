# Databricks SQL and Unity Catalog

The `databricks` package provides eight named workspace operations: warehouse discovery, Unity Catalog discovery and the SQL Statement Execution lifecycle.
Every invocation makes one upstream request, with no automatic retry, polling loop or result-link traversal.
SQL submission can execute writes as well as reads and can start/use warehouse compute; the connected principal's privileges determine what Databricks permits.
This package does not parse SQL to promise a read-only execution sandbox.

## Bind one workspace

Replace every reserved `https://workspace.invalid` URL in the selected template before saving it.
Use the exact workspace origin from the Databricks UI, not an account-console URL, SQL warehouse HTTP path or a cloud-storage endpoint.
The templates allow one explicit API origin and install no wildcard host:

| Cloud | Standard workspace origin format |
| --- | --- |
| AWS | `https://YOUR_DEPLOYMENT.cloud.databricks.com` |
| Azure | `https://adb-WORKSPACE_ID.NUMBER.azuredatabricks.net` |
| Google Cloud | `https://WORKSPACE_ID.NUMBER.gcp.databricks.com` |

Set each binding's `options.workspaceOrigin` to the same real, lowercase canonical origin, with no path, port, credentials, query or fragment.
The named option validates these standard commercial workspace hostname forms and rejects the account console.
Custom domains and sovereign-cloud hostname variants require a separately verified native definition.
A private deployment still needs the service's normal network policy and TLS configuration; this template does not alter them.

The generic package cannot compare a dynamic workspace option with a definition's host list at registration time.
The existing native router enforces the saved exact host allowlist on every operation's `upstream.request`, so the option itself does not authorize another destination.
No response field, internal result link or external signed URL is adopted as a host.
Use a separate definition for each workspace; moving a token or option to another workspace does not establish access there.

## Choose credentials

| Template | Owner and authentication | Setup |
| --- | --- | --- |
| `databricks-pat` | Personal by default; static Bearer PAT. | Set the workspace API origin, audience and owner-bound token. |
| `databricks-oauth` | Shared service principal; OAuth M2M client credentials. | Set the same workspace API origin and token endpoint, client ID and sealed OAuth client secret, then Connect through the operator API. |

For a personal PAT connection, the existing browser SDK accepts a write-only token collected in the app's setup UI:

```ts
await service.setCredential("databricks-work", { kind: "token", value: tokenFromSetup });
```

Discard the token from UI state after setup and never put it in a binding, URL or saved example.
A deliberately shared PAT definition is also supported when an operator supplies its credential and audience; requests then use that PAT identity for every permitted viewer.
A failed personal connection never falls back to a shared token.
PATs are workspace-specific and are not automatically renewed by this service.
Databricks identifies PAT authentication as legacy and recommends OAuth where possible; its current [PAT guidance](https://docs.databricks.com/aws/en/dev-tools/auth/pat) also describes scoped PATs.
Choose the applicable `sql` and `unity-catalog` API scopes for these operations, rather than adding token-management privileges.
Static definition scope metadata cannot grant a PAT additional upstream scopes.

The OAuth template uses the workspace's `/oidc/v1/token` endpoint, `client_secret_basic`, form `grant_type=client_credentials` and the documented `all-apis` scope.
Use a Databricks service principal assigned to the workspace and its Databricks OAuth secret, not an unrelated identity-provider token endpoint or a Microsoft Entra secret substituted into the same flow.
Map the response's `access_token` and `expires_in`; the shared protocol engine obtains replacement access tokens on use when expiry requires a new client-credentials exchange.
There is no refresh token or browser user-consent flow in this M2M recipe.
See the official M2M guides for [AWS](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-m2m), [Azure](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/oauth-m2m) and [Google Cloud](https://docs.databricks.com/gcp/en/dev-tools/auth/oauth-m2m).

`all-apis` does not grant the principal resource permissions it lacks.
The principal needs the appropriate workspace entitlements, permission to use the warehouse, and Unity Catalog privileges for the selected data.
The package neither creates those grants nor uses account-admin APIs.
A shared service principal acts as that principal, not as the Tableau viewer.
The templates do not implement OAuth U2M, OBO, cloud federation or account-level OAuth.

## Attach operations

For example, save this operation map, replace the reserved option marker and apply `tdas definitions update databricks-work operations.json`:

```json
{
  "operations": {
    "databricks.warehouses.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "workspaceOrigin": "https://workspace.invalid" }
    },
    "databricks.statements.execute": {
      "contractMajor": 1, "enabled": true,
      "options": { "workspaceOrigin": "https://workspace.invalid" }
    },
    "databricks.statements.get": {
      "contractMajor": 1, "enabled": true,
      "options": { "workspaceOrigin": "https://workspace.invalid" }
    }
  }
}
```

Add the other operations below with the same exact workspace option when needed.
Preserve existing enabled bindings when replacing an operation map.
The package accepts static or client-credentials authentication; operation attachment does not establish warehouse or table authorization.

| Operation | Request and result |
| --- | --- |
| `databricks.warehouses.list` | GET `/api/2.0/sql/warehouses`; returns visible warehouse IDs/names and available state/type metadata. |
| `databricks.catalogs.list` | GET `/api/2.1/unity-catalog/catalogs`; one page with `next_page_token` when more remains. |
| `databricks.schemas.list` | GET `/api/2.1/unity-catalog/schemas` with `catalog_name`; one page. |
| `databricks.tables.list` | GET `/api/2.1/unity-catalog/tables` with `catalog_name` and `schema_name`; one page including available column metadata. |
| `databricks.statements.execute` | POST one SQL statement with named parameters; returns the confirmed statement ID and current state, normally pending. |
| `databricks.statements.get` | GET one statement's state, available manifest and first inline result chunk. |
| `databricks.statements.chunk` | GET one chunk by `statement_id` and numeric `chunk_index`; returns the requested ID alongside the projected chunk. |
| `databricks.statements.cancel` | POST cancellation; returns `statement_id` and `cancel_requested: true`, not an invented canceled state. |

Discovery uses the published [warehouse](https://docs.databricks.com/api/warehouses/v1/list-warehouses), [catalog](https://docs.databricks.com/api/uc-catalogs/v1/list-catalogs), [schema](https://docs.databricks.com/api/uc-schemas/v1/list-schemas) and [table](https://docs.databricks.com/api/uc-tables/v1/list-tables) contracts.
Unity Catalog calls set `max_results=0` by default to select the provider's paginated mode.
The named bounds allow 0-1000 for catalogs/schemas and 0-50 for tables.
Pass an opaque `next_page_token` back as `page_token` with the same workspace and catalog/schema filters.
An empty page can still contain a next token; only an absent continuation establishes the end.
Warehouse listing uses its upstream list contract and does not invent a pagination token.
Named discovery projects business metadata and omits storage-location and unrelated infrastructure fields.

## Execute a parameterized statement

The package uses [Statement Execution v1](https://docs.databricks.com/api/statement-execution/v1/execute-statement) at `/api/2.0/sql/statements`, not the separate warehouse-scoped v2 API.
It explicitly sends `format: "JSON_ARRAY"`, `disposition: "INLINE"` and `wait_timeout: "0s"`.
The call submits asynchronously and does not wait for or poll a finished result.
Input SQL is bounded to 100,000 characters in this named contract.
Parameters supply named value markers such as `:region`; they are not textual SQL interpolation or authorization for arbitrary identifier construction.

```ts
const definition = "databricks-work";
const submitted = await service.capability<{
  statement_id: string; status: { state: string };
}>(definition, "databricks.statements.execute", {
  warehouse_id: selectedWarehouseId,
  statement: "SELECT region, revenue FROM main.sales.summary WHERE region = :region",
  parameters: [{ name: "region", value: selectedRegion, type: "STRING" }],
  row_limit: 1000,
});
// Retain submitted.statement_id in app state before requesting status.
const current = await service.capability<{
  statement_id: string;
  status: { state: string; error?: { error_code?: string; sql_state?: string } };
  manifest?: { truncated?: boolean; total_chunk_count?: number };
  result?: { data_array?: (string | null)[][]; next_chunk_index?: number; external_result: boolean };
}>(definition, "databricks.statements.get", { statement_id: submitted.statement_id });
```

Parameter values are strings or explicit null; optional scalar type text is validated by Databricks.
The API does not support positional `?` parameters or complex parameter types such as arrays/maps/structs.
The named contract uses a positive `row_limit` of at most 10,000, default 1,000, and a fixed `byte_limit` of 4 MiB.
These result limits can truncate a query result; inspect `manifest.truncated` rather than treating the returned rows as the full dataset.
The provider counts bytes using internal representations, so that byte limit does not guarantee JSON fits within the service's separate 8 MiB decoded response bound.
Request smaller results if a named response exceeds that bound.

Inspect `status.state` after each explicit status call.
`PENDING` and `RUNNING` are not empty successful result sets.
A SQL execution failure can arrive as HTTP 200 with `state: "FAILED"`; the package retains the statement ID, error code and SQL state and does not convert it to success or discard its identity.
Arbitrary provider diagnostic messages are omitted from the named projection; native responses remain available for troubleshooting.
Future state strings remain visible instead of being silently coerced into an existing state.
See [statement status](https://docs.databricks.com/api/statement-execution/v1/get-statement-result).

On success, JSON_ARRAY rows contain string representations of non-null values and actual nulls.
Use the manifest's column types to interpret values; do not automatically coerce identifiers, decimals or timestamps through JavaScript numbers.
The first chunk can include `next_chunk_index`.
Fetch the next chunk explicitly with `databricks.statements.chunk`, keeping the original statement ID and numeric index; the package never follows `next_chunk_internal_link`.
It returns one chunk, not a concatenated complete table, and does not poll for availability.

Cancellation is a separate explicit request:

```ts
const acknowledgment = await service.capability("databricks-work", "databricks.statements.cancel", {
  statement_id: submitted.statement_id,
});
```

The [cancel API](https://docs.databricks.com/api/statement-execution/v1/cancel-statement) acknowledges receipt; request status again to learn the terminal state.
Do not interpret acknowledgment as proof that work stopped before consuming compute or applying a mutation.
The browser closing, a fetch abort or an app session ending does not itself submit a cancellation.
A Data App owns its status/polling UI and recovery, and this package installs no durable Job handler.

## Large results and native routes

Named output never contains generated external cloud-storage links.
It strips external link records and internal result URLs from statement/chunk responses; `external_result: true` indicates that external links were present and their data was not returned inline.
The same flag is false for ordinary inline chunks.
When retrieving an externally submitted statement, that flag is a boundary, not a promise that the package downloaded its results.
Values deliberately selected by SQL remain business data; the package does not rewrite arbitrary strings inside query rows.

The provider supports other dispositions/formats and a separate v2 interface through native routing, for example:

```ts
const response = await service.fetch("databricks-work", `/api/2.0/sql/statements/${statementId}`, {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Databricks HTTP ${response.status}`);
const originalStatement = await response.json();
```

Validate native path identifiers and inspect provider status/body yourself.
Native responses retain the original provider surface; they are not passed through the named projection.
The [Statement Execution contract](https://docs.databricks.com/api/statement-execution/v1/statement-execution) describes INLINE limits and EXTERNAL_LINKS behavior.
External results use cloud-specific signed URLs that carry authority; Databricks credentials must not accompany requests to those destinations.
This package supplies no external-result downloader and does not widen a definition's API hosts to returned storage URLs.
For larger datasets, choose an explicitly designed native/cloud-storage workflow and review its credential and URL handling separately.

## Failure and verification boundaries

HTTP/429 failures use the shared bounded JSON/error helper; valid whole-seconds `Retry-After` is retained.
Malformed success envelopes fail explicitly instead of returning guessed rows or states.
After a submission transport failure, the remote statement may already exist and may have acted; do not blindly replay SQL.
Retain every confirmed statement ID and use it for later status/chunk/cancel operations.
A request-level error is different from a known `FAILED` SQL execution state.

`node --test test/databricks.test.ts` verifies both templates, standard workspace host forms, discovery paths/pagination, parameterized asynchronous submission, pending/failed IDs, inline manifests/chunks, string/null values, omission of signed URLs, cancellation acknowledgment, malformed/error responses and no retries.
A synthetic test uses the real token request/mapping functions to check workspace-local Basic client authentication, form scope/grant parameters and expiry, with no invented refresh token.
These are local contract tests; they do not prove workspace permissions, cloud deployment availability, warehouse execution, cancellation timing or SQL semantics against a live workspace.
No real credential, chargeable SQL statement or remote data mutation was used.
