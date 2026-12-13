# ClickHouse HTTPS analytics

The `clickhouse` template connects to one ClickHouse database HTTP interface over HTTPS.
It uses a database user's Basic username/password, not a ClickHouse Cloud control-plane API key or native TCP protocol.
Replace `https://database.invalid:8443` with the exact database HTTPS endpoint and port from your deployment before saving.
ClickHouse Cloud commonly uses HTTPS port 8443; an operator-managed installation can use a different configured HTTPS port.
Set the same `options.apiOrigin` in each binding and a fixed `options.database`.
There is no wildcard tenant host, redirect following, dynamic upstream URL or database creation.
The native router enforces the connection's exact allowlist.
Private instances require separately approved private-host routing.
See the official [HTTP interface](https://clickhouse.com/docs/interfaces/http) for database authentication, ports, parameters and query IDs.

The preset defaults to personal ownership.
A shared definition deliberately runs as one restricted database identity for its configured audience, rather than each viewer's own database user.
Seal credentials with the service's normal Basic credential setup; never put passwords in SQL, URLs or browser source.
Static credentials have no refresh exchange and must be rotated by the operator.

## Four reporting operations

| Operation | Purpose |
| --- | --- |
| `clickhouse.databases.list` | Query accessible database names and engine names. |
| `clickhouse.tables.list` | Query table metadata in the configured database. |
| `clickhouse.columns.list` | Query one table's column names, types, position, comment and default kind. |
| `clickhouse.query` | Execute one operator-bound SELECT/WITH query template using typed parameters. |

Discovery queries select fixed system-table columns and never return table DDL, storage paths or user credentials.
Metadata results are bounded to 1,000 rows and fail on overflow; no cursor is fabricated.
Use a deliberately filtered native system-table query when a deployment's metadata inventory exceeds that bound.

## Operator-bound parameterized queries

Only the operator's binding options contain SQL.
Browser input supplies parameter strings and optionally a UUID `queryId`; it cannot replace SQL, settings, host or database.
For example, attach `clickhouse.query` with:

```json
{
  "apiOrigin": "https://YOUR_DATABASE_HOST:8443",
  "database": "analytics",
  "query": "SELECT region, sum(revenue) AS revenue FROM orders WHERE region = {region:String} GROUP BY region",
  "rowLimit": 1000,
  "timeoutSeconds": 30
}
```

The Data App calls the existing SDK:

```ts
const result = await service.capability("clickhouse-db", "clickhouse.query", {
  queryId: crypto.randomUUID(),
  parameters: { region: "West" },
});
```

Placeholder names and ClickHouse types belong in the operator's SQL, such as `{region:String}` or `{minimum:UInt64}`.
Values are sent as documented `param_NAME` HTTP parameters, never interpolated into SQL.
The helper escapes control characters and backslashes in ClickHouse escaped text format before URL encoding, so callers supply ordinary strings without pre-escaping them.
Parameter text can appear in upstream HTTP query logs, so avoid sensitive values or configure logging appropriately.
Missing parameters and invalid typed values fail at ClickHouse rather than silently falling back to another query.
An omitted query ID becomes a generated UUID; successful/error envelopes retain that submitted ID for correlation.
A query ID is not an idempotency key, retry authorization or proof that cancellation succeeded.

## Read-only and resource boundaries

Every request sends server settings `readonly=1`, `max_execution_time`, `max_result_rows`, `max_result_bytes=4194304` and `result_overflow_mode=throw`.
The row bound defaults to 1,000 and allows 1-10,000; execution time defaults to 30 seconds and allows 1-60.
These limits can fail a query rather than returning a silently truncated dataset.
The service also rejects inconsistent row counts and responses exceeding the requested row count.
The SQL prefix check accepts SELECT/WITH templates for usability; it is not a SQL parser or authorization sandbox.
The database's own [read-only permissions](https://clickhouse.com/docs/operations/settings/permissions-for-queries), grants, quotas and settings constraints are the authority.

Provision a least-privileged reporting user with only the needed table reads.
Configure its profile so the requested protective settings are permitted and cannot be relaxed beyond operator policy.
A profile that prohibits changing these settings may reject the request, and the provider does not retry with weaker settings.
Use database-side constraints for hard resource ceilings, since query-level settings and distributed execution have server-specific behavior.
Read-only SQL can still be expensive, and external table functions can perform network reads when database privileges allow them.
Operators must review bound SQL and restrict external-resource privileges; `readonly` alone is not a network sandbox.
The provider does not expose arbitrary browser SQL or allow browser settings overrides.

## JSON and late errors

Requests use POST with SQL in the body and `default_format=JSON`.
Bound SQL should omit explicit FORMAT/SETTINGS clauses that conflict with this contract.
The [JSON format](https://clickhouse.com/docs/interfaces/formats/JSON) returns column `meta` names/types, ordered `data`, `rows`, optional pre-limit count and execution `statistics`.
The operation retains those fields and requests quoted 64-bit integers to avoid JavaScript integer precision loss.
Dates, decimals and complex types follow ClickHouse JSON semantics; applications should interpret values using `meta.type` rather than guessing from JavaScript types.

ClickHouse can report an execution failure after HTTP 200 headers have already been sent.
The request uses `wait_end_of_query=1` and a bounded buffer, but those settings do not make HTTP status alone conclusive.
The operation consumes the complete bounded JSON response before returning.
A JSON `exception` or nonzero `X-ClickHouse-Exception-Code` marks outcome `error` while retaining valid parsed rows and query ID; exception text is omitted.
Malformed JSON and error text appended after partial JSON fail as `provider-invalid-response`; incomplete rows are not promoted to a successful dataset.
HTTP errors and 429 are normalized provider errors, with no automatic retry.
An error response does not establish that the database query never started or consumed resources.

For large exports, native formats, progress streams or cancellation, use the existing `service.fetch` against the same configured origin and implement the relevant native lifecycle explicitly.
A disconnected client does not itself guarantee server-side cancellation.
This package does not operate ClickHouse Cloud service provisioning, network rules or user creation.

## Verification

Six synthetic tests capture Basic credential placement, metadata SQL, typed parameter encoding, query IDs and all protective request settings.
They cover HTTP 200 exception markers, malformed late-error tails, row-count mismatch, strict browser inputs and single-request 429 behavior.
No database credentials, private endpoint, live query or warehouse charge was used.
The tests establish wire contracts and failure handling, not a deployed server's grants, settings constraints or cancellation behavior.
