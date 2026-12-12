# PostgREST and Supabase Data API reporting

The `postgrest` package reads allowlisted tables/views through a PostgreSQL-compatible HTTP API rather than opening a database connection.
The same operations work with standalone PostgREST and Supabase's PostgREST-backed Data API.
No named workflow writes rows, executes RPC functions or runs SQL.

## Connection templates

| Template | Static credential input | Wire headers |
| --- | --- | --- |
| `postgrest-jwt` | Token containing a standalone PostgREST JWT. | `Authorization: Bearer <JWT>` |
| `supabase-publishable-key` | Current `sb_publishable_...` key. | `apikey: <key>` |
| `supabase-user-jwt` | Basic-shaped pair: username is the publishable key; password is the complete `Bearer <user JWT>` value. | `apikey` plus the exact `Authorization` value. |
| `supabase-secret-key` | Current `sb_secret_...` key, explicit privileged opt-in. | `apikey: <key>` |

The two values of the user-JWT template are independent secrets, carried using the existing header-pair placement rather than HTTP Basic on the wire.
The full Bearer prefix must be included in that template's password value because header-pair placement preserves each value exactly.
Standalone PostgREST JWT placement adds its Bearer prefix automatically.
JWTs are static credentials here; acquiring and refreshing a user session is not implemented.
Replace expired/revoked credentials through the normal connection lifecycle.

Supabase's [current API key guide](https://supabase.com/docs/guides/getting-started/api-keys) distinguishes application API keys from authenticated-user JWTs.
Publishable/secret keys are not JWTs and belong on `apikey`, not `Authorization: Bearer`.
A publishable key alone uses the anonymous role; adding a user JWT supplies authenticated-user context under database RLS policies.
Secret keys bypass RLS with elevated authority and require deliberate operator choice; a named table/column allowlist is not a substitute for database authorization.
The [migration guide](https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys) documents the legacy anon/service_role JWT key transition and end-of-2026 deprecation.
No new legacy-key template is supplied.
Compatibility behavior in other Supabase products, such as Edge Functions, is not used as evidence for Data API authentication.
These templates do not grant access to Auth administration, Storage, Edge Functions, Realtime or the Supabase Management API.

All templates ship reserved `.invalid` bases and require explicit setup before credentials are entered.
Standalone defaults to `https://tenant.invalid`; Supabase templates default to `https://tenant.invalid/rest/v1`.
Save the exact trusted PostgREST API base, such as your Supabase project's `https://<project-ref>.supabase.co/rest/v1`, then bind the identical `apiBase` operation option.
Use the regional/project endpoint supplied by the deployment rather than assuming a global proxy or changing regions in the app.
Bases must be canonical HTTPS without user information, query, fragments, wildcards, dot segments or trailing slash.
A root base or fixed path prefix is supported; private deployments remain subject to the operator's private-host policy and network access.
The router checks the saved destination, so an option cannot expand credential authority to another host/base.

## Explicit data contracts

Configure a nonempty `tables` allowlist containing schema, table and column names.
For example:

```json
{
  "apiBase": "https://tenant.invalid/rest/v1",
  "tables": [
    { "schema": "public", "table": "sales", "columns": ["id", "amount", "category"] }
  ]
}
```

The placeholder in this example must also be replaced for a real deployment.
Each request selects an exact configured schema/table pair and uses only permitted selected, filter and order columns.
Unknown bindings fail before an upstream request.
Identifiers use a conservative unquoted SQL-style shape; wildcard fields, nested relationship embedding, aliases, casts, arbitrary expressions and JSON-path selectors are not accepted.
Rows are projected again to selected column keys after decoding the response.
Selected JSON/JSONB columns retain their structured values, so operators must deliberately choose columns suitable for the Data App.
Row numbers that decode as integers outside JavaScript's safe integer range are returned as their original JSON numeric text, including inside nested JSON values.
Safe integers and ordinary fractional numbers remain numbers; large integer strings can be reused as exact filter values.
Missing fields stay absent; null stays null.
Exposed schemas, schema usage, relation privileges and RLS remain database responsibilities.
The [PostgREST schema guide](https://docs.postgrest.org/en/stable/references/api/schemas.html) documents exposed-schema restrictions and `Accept-Profile` for GET/HEAD.
The helper always supplies that header instead of depending on the deployment's default schema.
The local allowlist restricts named operations; native requests retain the saved base and credential's full authority.

## Reading and counting

`postgrest.rows.list` performs one GET with explicit columns, filters, ordering, limit and offset.
For example:

```json
{
  "schema": "public",
  "table": "sales",
  "columns": ["id", "amount"],
  "filters": [{ "column": "category", "operator": "eq", "value": "books" }],
  "order": [{ "column": "id", "direction": "asc" }],
  "limit": 100,
  "offset": 0,
  "count": "exact"
}
```

Page size is 1-1000, default 100; offset is bounded to 1,000,000 locally.
The database/API can enforce a smaller row cap.
Ordering is required; use a stable unique final key to reduce offset-page duplicates or skips during concurrent changes.
Supported filters are eq, neq, gt, gte, lt, lte, like, ilike, is and in, joined as ordinary repeated PostgREST predicates.
Configured columns named `select`, `columns`, `on_conflict`, `order`, `limit`, `offset`, `and` or `or` remain usable as filters alongside projection, ordering and paging.
The helper quotes those filter parameter keys using the field-name grammar in the [PostgREST v16.8 query parser](https://github.com/PostgREST/postgrest/blob/v16.8/src/library/PostgREST/ApiRequest/QueryParams.hs).
Use `is` with null/true/false/unknown instead of equality against SQL null.
Scalar filters send the supplied text as the operator value.
Numeric filters accept finite fractional values and safe integer numbers.
Use strings for larger integer values, including elements of an `in` filter; unsafe integer numbers fail input validation before any provider request.
Within an `in` filter, string elements are quoted and escaped before the complete parameter is URL encoded.
No raw `or` expression, SQL string, arbitrary operator or function endpoint is accepted.
The [tables/views reference](https://docs.postgrest.org/en/stable/references/api/tables_views.html) defines filter, selection and ordering behavior.

`postgrest.rows.count` performs HEAD with the same binding and filters, `limit=0` and a requested exact/planned/estimated count.
It reads header metadata without trying to parse an empty JSON body.
It returns no row payload and does not replace missing count evidence with zero.
Exact counts may be expensive on large tables.

Both operations preserve HTTP status, Content-Range, returned range and optional total.
Totals are decimal strings so large PostgreSQL counts do not lose precision in JavaScript.
`countKind` is exact/planned/estimated only when confirmed by `Preference-Applied`; a total without confirmation is unconfirmed.
Unknown totals remain null.
A planned total uses database statistics; estimated mode mixes exact and planned behavior according to server thresholds.
The [pagination/count guide](https://docs.postgrest.org/en/stable/references/api/pagination_count.html) explains ranges, short server-capped pages and count accuracy.
The list helper advances `nextOffset` from the returned range end, rather than the requested page size.
Only a confirmed exact count determines `hasMore`; estimated, planned, unconfirmed or absent totals yield null.
A short page alone does not prove exhaustion; a nonempty range can provide a candidate next offset without a completeness claim.
An exact exhausted/empty response has no next offset.
Each call returns one page and never fetches another automatically.
Counts and rows reflect visibility under the active role/RLS and are not evidence that hidden rows do not exist.
Multiple pages/count calls are not a shared database snapshot.

## Failures, native coverage and evidence

HTTP 200 and 206 pages remain distinct in `httpStatus`; an out-of-range 416 remains an explicit HTTP failure.
HTTP 429 becomes `postgrest-rate-limited` with a valid Retry-After hint; other non-success statuses retain upstream status metadata.
Malformed rows, inconsistent ranges and invalid successful JSON fail as `postgrest-invalid-response` without exposing database error bodies.
Responses are limited to 8 MiB and encoded queries to 20,000 characters.
No automatic retries occur.
Native requests can use broader exposed PostgREST reads within the saved authority, with their own schema/response contracts.
Any future row-write workflow needs its own explicitly bound write contract and permissions; none is enabled by these read helpers.

`test/postgrest.test.ts` exercises the real registry and validated Supabase template with synthetic responses.
`test/postgrest-service.test.ts` exercises authenticated HTTP list/count input validation and row output using synthetic provider data.
Coverage includes projected GET/profile headers, quoted filter grammar, ordering, actual-range continuation, estimated/unknown totals, exact empty pages, HEAD without a body, large counts, pre-request schema/table/column rejection, unsafe query shapes, 416/429/malformed failures, no replay and all four credential header formats.
Additional checks verify reserved column filters alongside paging, unsafe numeric filter rejection, exact string filters and large row integers inside structured JSON.
Run `npm run build` first to prepare the release assets used by the HTTP fixture.
Then run `node --test --test-global-setup=test/support/global.ts --test-concurrency=1 test/postgrest.test.ts test/postgrest-service.test.ts` with local Postgres and Redis available, followed by `npm run typecheck`.
No live tenant, secret, database schema change, RLS policy or runtime authorization was tested.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
