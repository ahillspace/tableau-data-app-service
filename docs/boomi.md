# Boomi integration reporting

`boomiProvider` supplies three account-bound read queries for process catalogs and execution reporting.
The shared `boomi` preset uses existing HTTP Basic credential custody: enter `BOOMI_TOKEN.<Boomi username>` as the sealed username and the API token value as its password.
Create an API token restricted to the intended account where supported; do not enter an SSO password, one-time code or JWT-generation endpoint as a substitute for this preset.
The package neither creates nor refreshes Boomi JWTs and needs no new runtime authentication primitive.
API Access and the object's read privileges remain required regardless of successful token authentication.
ExecutionRecord and ExecutionSummaryRecord require API and VIEW_RESULT privileges in the target environment.
ComponentMetadata query requires Build Read; folder restrictions can impose additional folder/parent-folder access prerequisites.
No privileges are granted by attaching a named operation.

Select `region: "us"` for `https://api.boomi.com/api/rest/v1` or `region: "gb"` for `https://api.platform.gb.boomi.com/api/rest/v1`.
The shipped preset is US; change its exact API base to GB when selecting the GB binding.
These are the two current regions in the official Platform OpenAPI, not an inferred arbitrary control-plane host list.
Every named request fixes the account ID in the operator binding and uses `/{accountId}/{object}/query` or `queryMore`.
Region/definition mismatches fail the existing allowed-host check, and app input cannot supply another URL/account/process/folder.
The definition audience can also call the regional Platform API with the connection’s full account and object privileges, including writes if granted.
Limit the integration identity to the required accounts, environments and read privileges and select sites trusted with that access.

`boomi.processes.query` queries ComponentMetadata with fixed `type=process`, bound `folderId`, `currentVersion=true` and `deleted=false`.
This avoids the provider's default inclusion of previous/deleted revisions and avoids the payload-bearing Component definition endpoint.
It projects process ID/name, folder, version/current/deleted state and lifecycle dates, omitting created/modified user identities and configuration data.
This is a Build catalog, not proof of which process version is deployed in every environment.

`boomi.executions.query` fixes one `processId` and optional `atomId`, with a caller time range of at most seven days and optional documented execution status.
The helper builds a GroupingExpression combining process/runtime constraints and `executionTime BETWEEN [from,to]`, with executionTime descending sort.
It returns one ExecutionRecord page with execution identity, state/type, runtime/process identity, run times and duration/document counts/sizes when provided.
The `executionDuration` unit is milliseconds; document sizes are bytes.
Execution message, `reportKey`, actor credentials and document/runtime payloads are omitted.
Boomi specifically warns that `reportKey` can contain an API key for External Provider runtime authentication, so it is never returned.
No ProcessLog, ConnectorDocument, ExecutionRequest, rerun, cancel or process launch endpoint is called.

`boomi.low-latency.summary` queries the separate ExecutionSummaryRecord API using a fixed process/runtime and `timeBlock BETWEEN [from,to]`.
It preserves provider status-grouped execution counts, elapsed/launch/max elapsed milliseconds and document volume counters for returned time blocks.
This object reports processes using the Low Latency option; it is not a universal aggregate for all ordinary process executions.
Query fields use `processId` and `atomId`, while native response identity fields are `processID` and `atomID`; the helper preserves that distinction deliberately.
Do not add these native Low Latency aggregates to individual execution rows as if they were disjoint event sets or interpret a single page as a full-account total.
A time block's start is the reporting timestamp; the package does not split blocks into invented partial-interval metrics.

Boomi's query page ceiling is 100 records, not a caller-supplied page-size control.
Each operation retains `numberOfResults` when supplied, projected `result` and optional opaque `queryToken`.
Supply that token on a subsequent call, retaining the same binding and original time/status inputs for execution/summary reads.
The helper sends the token alone as an unquoted `text/plain` POST body to the same object's `queryMore`; it does not JSON-wrap it or reinterpret it as a URL.
Response binding checks still apply on continuation, including process, account/runtime where provided, catalog folder/state and requested reporting time/status.
Wrong rows, malformed counts, oversized pages and repeated tokens fail explicitly rather than returning data from another query as a successful report.
The helper never follows pages automatically, persists a token as a durable checkpoint or treats an opaque query token as authorization to widen a binding.
Tokens are time-sensitive; use the latest returned token and process pages sequentially, because Boomi warns that delayed or concurrent queries can invalidate them.

Provider retention, Low Latency availability and report generation delay remain authoritative; this package does not poll until completion or promise an immutable execution ledger.
Numeric JSON counters larger than JavaScript's safe integer range fail explicitly rather than being rounded into inaccurate reports.
Shared HTTP/429 errors are bounded and never replayed.
Boomi can also report rate-limit or service unavailability with HTTP 503, which remains a failure rather than an empty successful result or an automatic rerun instruction.

Sources: [current Basic token prefix and regional hosts](https://developer.boomi.com/docs/APIs/PlatformAPI/Introduction/Platform_API_and_Partner_API_authentication), [process metadata filters/read permissions](https://developer.boomi.com/docs/api/platformapi/ComponentMetadata), [ExecutionRecord fields and privileges](https://developer.boomi.com/docs/api/platformapi/ExecutionRecord), [Low Latency summary semantics](https://developer.boomi.com/docs/api/platformapi/ExecutionSummaryRecord), [raw-token query paging](https://developer.boomi.com/docs/APIs/PlatformAPI/Introduction/Query_paging), and [official Platform OpenAPI](https://developer.boomi.com/APIs/platformOpenAPISpec.json).
Synthetic query/projection, response casing/units, regional queryMore and scope/error checks are in `test/boomi.test.ts`.
No real account, token, process execution, payload, job creation or network write was accessed.
