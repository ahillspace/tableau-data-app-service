# Fivetran pipeline observability

`fivetranProvider` exports nine opt-in reporting operations from `src/extensions/fivetran/operations.ts`.
Catalog template `fivetran` uses a scoped API key as the sealed Basic username and its API secret as the sealed Basic password.
A scoped key inherits the Fivetran user's RBAC permissions; choose an appropriate read-oriented user role and resource access.
Named reads do not reduce the underlying key's authority.
The package uses the exact `https://api.fivetran.com/v1` host and current documented `connections` routes, with `Accept: application/json;version=2` where the current reference requires it.
No source/destination configurations, API keys, source credentials, Connect Card URLs, setup-test messages or raw failure reasons are returned.

| Operations | Data |
| --- | --- |
| `fivetran.groups.list`, `groups.get` | Destination-group identities, names and creation dates |
| `fivetran.connections.list`, `connections.get` | Source connector service/schema/group, schedule, pause and sync/setup/update states, latest success/failure |
| `fivetran.destinations.list`, `destinations.get` | Destination identities, services, region and setup state |
| `fivetran.connections.sync-history` | Sync IDs/status/timestamps and extract/process/load volumes |
| `fivetran.connections.schemas` | Case-sensitive schema/table/column selection and destination names |
| `fivetran.connections.columns` | Explicit source-table column configuration |

Only the first operation name in each row is fully prefixed for readability; every operation uses `fivetran.`.
The connection represents the source pipeline in Fivetran's API; a separate invented source-instance resource is unnecessary.
Join connection `group_id` to groups/destinations for a portfolio view.
Connection status and historical sync failure remain reporting data, not a successful-data-quality verdict.
Free-form failure reasons, task/warning diagnostics and row-filter literals are omitted because they can contain source data or credentials.
Sync stage volumes are native megabytes, nullable when unavailable, and are not row counts or billed usage.
In `fivetran.connections.list` and `fivetran.connections.get`, `sync_frequency` and `daily_sync_time` can be null or absent.
Schedule metadata remains descriptive; the package never changes scheduling.

All list operations retrieve one page with a 1-1000 `limit`, locally defaulting to 100, and preserve opaque `next_cursor` when supplied.
Return it unchanged as `cursor` to the same operation and filters; do not treat it as a URL.
There is no automatic traversal, snapshot consistency or inferred completeness based on item count.
Sync history accepts ISO timestamps with a positive interval of at most seven days.
When a bound is omitted, Fivetran applies its documented one-hour default around the other bound.
Fivetran also rejects a start time more than seven days in the past; the provider remains authoritative for this moving retention boundary.
The deprecated `duration` argument is not installed.
An unfinished history entry can have a null end time.

Schema configuration is not a full warehouse schema or sample-data inspection.
The provider's `columns` response can contain only columns whose enabled setting was explicitly changed after initial sync.
Do not infer absent columns are missing at the source or disabled.
`connections.columns` can interact with the source and consumes Fivetran's source-interaction quota even though it is a read.
No schema reload, source test, sync, historical resync, connector creation/update or administrative operation is installed.
Current sync initiation has a provider result field, but the verified reference does not supply a caller idempotency contract sufficient to resolve an interrupted trigger.
Use the native API only under an independently designed explicit mutation/reconciliation flow if triggering is needed.

Responses are bounded to 8 MiB and require the documented `code: Success` envelope; malformed or provider-declared failures are rejected.
HTTP 401/403/404 retain their upstream status through `fivetran-http-error` without raw provider response text.
HTTP 429 produces `fivetran-rate-limited` with a validated `Retry-After` seconds hint when supplied.
Rate limits apply at account level, including an overall rolling-hour quota and separate source-interaction quotas.
The package never retries, walks cursors or replays business actions.

Evidence: [current official OpenAPI definition](https://fivetran.com/assets-docs/openapi/file_v1.json), [scoped key and Basic authentication](https://fivetran.com/docs/developer-resources/rest-api/getting-started/authentication), [connection resource](https://fivetran.com/docs/developer-resources/rest-api/api-reference/connections), [history bounds](https://fivetran.com/docs/developer-resources/rest-api/api-reference/connections/retrieve-connection-sync-history), and [rate limits](https://fivetran.com/docs/developer-resources/rest-api/getting-started/rate-limiting).
The inspected OpenAPI artifact reports update `2026-11-22T20:07:36.840Z` and source hash `57487faa9f7f0feff9305fbeeb306a5ec8a9f39333a7be8b0305612dbe2dba81`.
`test/fivetran.test.ts` uses synthetic responses to verify installation, exact routes/media versions/cursors, secret projection, schema identifiers, nullable connection schedule metadata, history and errors.
No authenticated account call or remote write was used.
