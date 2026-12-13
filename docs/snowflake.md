# Snowflake SQL API

The Snowflake package submits one explicitly requested SQL statement and exposes separate status, partition and cancel operations.
It uses the existing static Bearer credential engine for a programmatic access token or an independently acquired OAuth access token.
No SQL is executed during template setup or operation discovery.
The package does not create a warehouse, wrap SQL in a transaction, poll automatically or retry a business request.

## Bind one exact account

Start from `snowflake-pat` or `snowflake-oauth-token`.
Both templates deliberately ship with `https://tenant.invalid/api/v2`, a reserved non-production destination.
Replace it with exactly one account's SQL API base before saving a credential, and set the intended trusted-site audience.
For example, `https://myorganization-myaccount.snowflakecomputing.com/api/v2` illustrates the standard account-name form.
Use the actual account URL reported by Snowflake, rather than deriving one from an organization name, region or arbitrary account label.

Snowflake documents standard organization/account URLs, legacy locator/region/cloud URLs and private-connectivity variants containing `privatelink`.
Some older locator formats have regional exceptions, so the package never constructs a hostname from separate region fields.
The named options accept a concrete HTTPS origin under `.snowflakecomputing.com`, including regional and private-connectivity forms, without a wildcard, credentials, path, query or custom port.
Other Snowflake domain families or deployment-specific URLs are outside this named helper's contract and require separately verified configuration.
Private connectivity also requires the operator's network reachability and the service's explicit private-host setting when private addresses are needed.
See [Snowflake account URLs](https://docs.snowflake.com/en/user-guide/organizations-connect) and [account identifiers](https://docs.snowflake.com/en/user-guide/admin-account-identifier).

Operation bindings use contract major `1` and operator-controlled options:

```json
{
  "accountOrigin": "https://myorganization-myaccount.snowflakecomputing.com",
  "tokenType": "PROGRAMMATIC_ACCESS_TOKEN"
}
```

Set `tokenType` to `OAUTH` for the OAuth-token template.
The token-type header is optional in Snowflake's protocol, but these helpers send it explicitly.
Business inputs cannot supply an account URL, host or arbitrary headers.
Every request selects `${accountOrigin}/api/v2`, and the service rejects it unless that concrete base is allowed by the saved definition.
Keep one exact account base in each definition; changing a saved endpoint starts a new definition generation and disconnects old credentials.
A binding option cannot widen the definition's allowed destinations.

## Credentials and permissions

Create a Snowflake programmatic access token with the intended user/role restrictions, or obtain an OAuth access token using an authorized external flow.
Store it through the service's existing write-only static credential setup.
The templates default to personal ownership; select shared ownership deliberately before creation if the audience should use an operator-owned Snowflake identity.

The service sends `Authorization: Bearer <token>` and the selected `X-Snowflake-Authorization-Token-Type`.
It also sends the required application `User-Agent`, JSON content type and accept header.
The templates do not acquire OAuth tokens, rotate PATs or implement key-pair JWT authentication.
An expired or revoked static token must be replaced through the existing connection setup.
Snowflake network policies, token role restrictions, warehouse access and object privileges still apply.
The service's outbound addresses must satisfy the account's network policy when one is required for the selected PAT.
See [SQL API authentication](https://docs.snowflake.com/en/developer-guide/sql-api/authenticating) and [programmatic access tokens](https://docs.snowflake.com/en/user-guide/programmatic-access-tokens).

## Submit, then inspect the result

The package exports `snowflakeProvider` with four operations:

| Operation | Request and input |
| --- | --- |
| `snowflake.sql.submit` | `POST /api/v2/statements`; required caller-owned UUID `requestId` and SQL `statement`; optional `async`, explicit `retry`, execution `timeout`, database/schema/warehouse/role context and typed `bindings`. |
| `snowflake.sql.status` | `GET /api/v2/statements/{statementHandle}`; required handle and optional request UUID; checks once and can return the first result partition. |
| `snowflake.sql.partition` | Same GET with a nonnegative `partition` index; returns one explicit partition. |
| `snowflake.sql.cancel` | `POST /api/v2/statements/{statementHandle}/cancel`; required handle and optional request UUID; explicitly requests cancellation once. |

Submit defaults to `async: true` and fixes `MULTI_STATEMENT_COUNT` to `"1"`.
Snowflake enforces that statement count; the helper does not split SQL text or add transaction statements.
Named timeouts range from 1 to 604800 seconds, and SQL text is locally bounded to 1000000 characters.
Context names remain case-sensitive native Snowflake values.
Bindings use native `{ type, value }` objects, with string or null values, rather than interpolating values into SQL text.
Only the selected binding structure is validated locally; Snowflake validates its SQL type names and values.
For other SQL API parameters or multi-statement/transaction workflows, use native routing and the provider's explicit contracts.
See [submitting SQL](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests) and the [SQL API reference](https://docs.snowflake.com/en/developer-guide/sql-api/reference).

```ts
const requestId = crypto.randomUUID();
// Keep this UUID with the exact statement, bindings and execution context for recovery.
const result = await service.capability("my-snowflake", "snowflake.sql.submit", {
  requestId,
  statement: "select ?",
  bindings: { "1": { type: "FIXED", value: "123" } },
  async: true,
});
```

This example does not run automatically; use an actual definition and an explicitly intended SQL statement.
The helper is not a read-only SQL classifier.
Use a Snowflake role with read-only privileges when the Data App should only read data.

## HTTP statuses, pending work and partitioned rows

Named results preserve the provider's HTTP status as `httpStatus` alongside an explicit `outcome`.
The service's capability transport returns this structured result; native routing instead preserves the original upstream HTTP status directly.
Known request IDs and valid statement handles remain in the structured result even after subsequent body verification or transport failures.
The result never uses a returned `statementStatusUrl` or HTTP redirect as a credential destination.

| Outcome | Meaning |
| --- | --- |
| `pending` | HTTP 202 with a handle, or HTTP 429 with a known handle. Inspect `retryAfterSeconds` and check status later. |
| `complete` | One verified HTTP 200 result partition, with `data` and any returned `resultSetMetaData`. This is not a claim that all partitions were retrieved. |
| `failed` | Confirmed HTTP failure, including 422 statement errors or 408 execution timeout/cancellation. |
| `cancelled` | A documented HTTP 200 cancellation success code (`0` or `000604`) was returned. |
| `rate-limited` | HTTP 429 without a known handle; it does not prove that a submitted statement was never executed. |
| `unknown` | Transport/body verification failed or the returned handle did not match the requested identity; inspect Snowflake before any resubmission. |

Snowflake can return pending work even when `async` is false, so every caller must handle the pending path.
A status response may also use HTTP 429 while execution remains in progress.
The helper preserves a valid `Retry-After` hint as seconds, including zero, without sleeping, polling or replaying.
It accepts a delay in seconds or an HTTP date and omits invalid or absent hints.
Statement failures retain safe provider `code` and `sqlState` values and the known handle; free-form provider messages are replaced by generic messages because they can include SQL text or values.
See [response handling](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses) and [SQL API errors](https://docs.snowflake.com/en/developer-guide/sql-api/handling-errors).

On a complete first response, inspect `resultSetMetaData.partitionInfo` and retain the column `rowType` metadata.
Fetch additional partitions by their explicit index rather than treating the first `data` array as the complete result set.
Later partitions may omit the metadata, so the app must keep the first partition's column information.
Rows remain arrays of strings and SQL nulls; the helper never coerces large integers or decimals to JavaScript numbers.
Subsequent partitions use gzip JSON in Snowflake's documented protocol.
The helper decodes gzip as a stream, applies its 8 MiB limit to decoded bytes and waits for stream cleanup on failure.
It reads at most one bounded JSON response per operation and does not merge partitions.
If a response exceeds that bound or cannot be verified, the outcome remains unknown with any previously known identities intact.
Native routing remains available for provider partitions or bodies beyond the named helper's bound and preserves upstream content encoding.
Snowflake code `391908` signals an oversized/incomplete result set; retained code and partition metadata must be inspected before claiming all rows were retrieved.

## Explicit recovery and cancellation

Keep the original request UUID before the first submit call.
After an uncertain submission, inspect known handles and Snowflake history first.
If deliberate resubmission is needed, supply the same request UUID, identical SQL/bindings/context and `retry: true`.
Snowflake documents this request-ID/retry mechanism to avoid repeating a statement that already executed successfully.
The helper does not persist an original-body digest or prove that a caller supplied an identical retry body; the caller owns that recovery invariant.
Do not generate a fresh UUID and assume an uncertain mutation is safe to repeat.
See [Snowflake resubmission semantics](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests#resubmitting-a-request-to-execute-sql-statements).

Cancellation is a separate explicit action on the known handle.
A failed or uncertain cancel retains that handle, and a cancel request does not retroactively establish whether earlier SQL effects committed.
No helper opens, commits or rolls back a transaction implicitly.

## Native API use

The definition also supports native SQL API calls within its exact saved account base.
Send the appropriate token-type header and `User-Agent`, and check the provider's original HTTP status and response contract.
For example, a native GET can retrieve a known handle under `/statements/{statementHandle}` with the same definition.
Other Snowflake REST domains or data-plane destinations require their own destination and credential assessment.
A returned URL or discovered account name does not widen this connection's saved host authority.

## Verification

`node --test test/snowflake.test.ts` passes 18 synthetic tests through registered operations and validated templates.
Coverage includes all four routes, exact saved-account destination checks, PAT/OAuth options, native Bearer placement, required headers, request UUID/retry encoding, one-statement submission, binding preservation, 202/408/422/429 outcomes, partition precision/nulls, gzip decoding and decoded-size bounds, cancellation codes and confirmed identity retention after uncertainty or malformed bodies.
Typecheck and targeted Biome checks passed for the addition.
Official Snowflake documentation establishes the external contract; no live account, token, warehouse query, paid operation, cancellation or mutation was used.
Private connectivity, account policy enforcement and live SQL acceptance remain untested.
