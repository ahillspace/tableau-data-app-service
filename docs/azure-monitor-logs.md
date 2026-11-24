# Azure Monitor Log Analytics aggregate reporting

`azureMonitorLogsProvider` supplies three fixed KQL aggregate reports in one operator-bound commercial Log Analytics workspace.
Use the `azure-monitor-logs` preset with shared-only Microsoft Entra client credentials.
Replace `YOUR_TENANT_ID` with the exact tenant, configure the client ID and enter the client secret in TDAS's sealed shared machine credential form.
The token request is form-encoded `client_secret_post` to that tenant's `/oauth2/v2.0/token` endpoint.
The preset deliberately uses `https://api.loganalytics.io/.default`, matching Microsoft's documented raw client-credentials example, while business calls use the current `https://api.loganalytics.azure.com/v1` host.
Microsoft documents the `.io` API endpoint as retained during the `.azure.com` migration; these endpoint/audience names are not interchangeable with Azure Resource Manager or Logs Ingestion scopes.
No `/common` tenant, demo key, managed identity metadata request or query-string token is used.

Assign the service principal least-authority workspace/table query permissions through Azure RBAC; Microsoft's access guide uses Reader as an example and recommends more granular roles where appropriate.
A successful Entra token does not grant workspace access, table visibility or authority to use every Azure Monitor API.
The current focused access guide explicitly supports client-credentials tokens for the Logs API and shows the grant request.
An older timeout/error article advises ARM for some client-credential failures, so this package does not infer that every `UnauthorizedClient` is transient or automatically switch endpoints/audiences.
Check workspace RBAC and the current API setup instructions when authorization fails; this package has no live service-principal verification evidence.
The preset is not for the ARM management-plane query route, Application Insights, metrics, Logs Ingestion or sovereign clouds.

Bind the exact workspace GUID as `workspaceId` in each named operation.
That GUID is the Log Analytics workspace/customer ID, not an ARM resource path or Entra tenant ID.
Caller input contains only `from` and `to` timezone-qualified datetimes with an increasing span of at most seven days.
The request body supplies that exact `timespan`, a fixed package-owned KQL query and no additional `workspaces` collection.
No app input or public option accepts arbitrary KQL, table names, column selections, a resource override, cross-workspace expressions or export destinations.

- `azure-monitor-logs.activity.summary`: `AzureActivity` record counts grouped by documented `CategoryValue` and `ActivityStatusValue`, ordered by count and capped at 100 groups.
- `azure-monitor-logs.heartbeat.summary`: `Heartbeat` sample counts and approximate distinct Computer counts grouped by `OSType`, capped at 100 groups; no computer names or IP addresses are returned.
- `azure-monitor-logs.usage.summary`: `Usage` quantity sums grouped by `DataType` and `QuantityUnit`, capped at 100 groups; quantity is the provider's ingestion-volume measure, not a price or invoice calculation.

The selected tables must exist and be authorized in the workspace.
Empty data does not prove ingestion health, and absent tables/permissions remain explicit provider errors.
Heartbeat `dcount` is an approximate cardinality estimate, not an exact inventory of machines.
Usage rows are hourly aggregates selected by their `TimeGenerated` bucket start; arbitrary partial-hour input does not turn them into precise metering for that sub-hour period.
Activity counts count records, not deduplicated user operations or unique incidents.
No raw caller claims, authorization blobs, log messages, computer identities, dynamic property bags or credentials are projected.
Native definition routing/audiences remain separate controls and can expose broader API data if configured broadly.

Every operation performs one `POST /workspaces/{workspaceId}/query` with JSON content type and `Prefer: wait=30`.
The time and row bounds reduce the reporting surface but do not guarantee scan cost or provider execution complexity; no tenant query was run during implementation.
There is no polling, arbitrary job lifecycle or automatic replay.
These query results have no invented cursor pagination.
A 100-row result sets `possiblyLimited: true`; the helper does not claim that all possible groups were returned or silently traverse another page.

Results retain native table names, ordered column names/types and scalar row arrays, validated against the fixed report's exact column contract.
Unexpected tables, wrong columns, wrong row widths, oversized pages and unsafe-integer count values fail explicitly.
HTTP 200 containing `error.code: PartialError` returns `outcome: partial` with confirmed tables, a safe code and detail count; raw messages/details are omitted.
An error without tables returns `outcome: error`, and documented HTTP 204 returns `outcome: no-data` with the original status.
Malformed/empty HTTP 200 responses fail rather than being reinterpreted as no data.
HTTP failures and 429 retry hints use the shared bounded JSON reader without automatic retries.

The current documentation also supports delegated authorization code with PKCE and `Data.Read` for signed-in user applications, subject to user RBAC.
No delegated preset is shipped in this shared-only package, and `.default` client-credentials configuration is not relabeled as delegated permission.
A separate personal configuration would need deliberately verified consent and authority.

Sources: [API access, endpoint migration, RBAC and client-credentials example](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/access-api), [request/timespan format](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/request-format), [table response and PartialError](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/response-format), [timeout and HTTP 204/error behavior](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/timeouts), [AzureActivity schema](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/azureactivity), [Heartbeat schema](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/heartbeat), [Usage schema](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/usage), and [Kusto dcount approximation](https://learn.microsoft.com/en-us/kusto/query/dcount-aggregation-function).
Synthetic wire, typed table, partial/204, query restriction and preset/registry checks are in `test/azure-monitor-logs.test.ts`.
No real tenant, workspace, paid query, token exchange or private telemetry was accessed.
