# Amazon Athena existing-query reporting

`athenaProvider` from `src/extensions/aws-athena/operations.ts` exposes `aws-athena.queries.list`, `aws-athena.queries.get` and `aws-athena.queries.results`.
The `aws-athena` template uses static authentication and the shared AWS SigV4 placement `{ "kind": "aws-sigv4", "service": "athena", "region": "us-east-1" }`.
It reads existing approved query executions and never starts, stops or retries an execution.

## Fixed account, namespace and executions

Use an IAM identity in the intended AWS account, restrict its policy to the chosen workgroup, and seal its AWS access key, secret key and optional temporary session token through the shared AWS credential setup.
Temporary credentials require their actual expiry and replacement before expiry; this provider does not call STS, assume roles or refresh credentials.
The signing/custody layer owns those credentials and signs the exact outbound request.
No credential, session token, signing header or AWS account selector is accepted from a Data App caller.

The template's exact destination is `https://athena.us-east-1.amazonaws.com`.
Operation options require a matching region, workgroup, catalog, database and 1 to 50 unique preapproved query execution IDs:

```json
{
  "region": "us-east-1",
  "workgroup": "reporting",
  "catalog": "AwsDataCatalog",
  "database": "analytics",
  "queryExecutionIds": ["11111111-1111-4111-8111-111111111111"]
}
```

For another supported region, change the definition's exact host, SigV4 placement region and operation option together.
The initial regional subset is `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `eu-west-1` and `eu-central-1` using standard commercial endpoints.
FIPS, dual-stack, China, GovCloud and arbitrary endpoints are outside this named contract.
The router rejects an operation's regional host when it differs from the definition's allowlist, and the shared signer must agree with that host and service.
There is no AWS account-routing header: the credential's principal and IAM workgroup ARN define the AWS account boundary.
Native routing remains as powerful as those IAM credentials.

`queries.list` calls [BatchGetQueryExecution](https://docs.aws.amazon.com/athena/latest/APIReference/API_BatchGetQueryExecution.html) for the configured IDs only; it does not enumerate all queries in the account or workgroup.
It preserves per-ID failure codes, omits arbitrary error messages, and reports `partial: true` if any configured execution was unprocessed.
Missing/duplicate/unexpected batch identities fail rather than silently dropping configured queries.
`queries.get` calls [GetQueryExecution](https://docs.aws.amazon.com/athena/latest/APIReference/API_GetQueryExecution.html) for one caller-selected ID from that allowlist.
Every successful execution must match the configured workgroup, catalog and database exactly.
Missing context cannot prove that boundary and fails closed; select executions originally submitted with explicit catalog/database context.
A named saved-query ID is not a query execution ID.

The [Athena IAM reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_athena.html) lists `athena:BatchGetQueryExecution`, `athena:GetQueryExecution` and `athena:GetQueryResults` on the selected workgroup resource.
Grant only the actions needed by installed operations.
For customer S3-backed results, result retrieval also needs narrowly scoped S3 `GetObject` and applicable encryption-key permissions.
S3 access independently permits reading result objects even if Athena `GetQueryResults` is denied; an Athena-only deny does not protect an otherwise accessible result bucket.
[Managed query results](https://docs.aws.amazon.com/athena/latest/ug/managed-results.html) use workgroup-scoped result access instead of requiring an operator-selected S3 results bucket; customer encryption keys can introduce additional key permissions.
No StartQueryExecution, Glue enumeration, S3 write, Lambda invocation or broad Athena managed policy is required by these existing-result reads.

## Results and status semantics

Metadata retains native status, numeric AWS epoch timestamps, statement type, engine version, scan bytes, timings, DPU count and result-reuse indicators when available.
It strips SQL, execution parameters, free-form errors/reasons, result bucket locations, manifests and key configuration.
A provider error's `Retryable` flag remains metadata and does not authorize replay.

`queries.results` first verifies execution metadata and requires `SUCCEEDED`, then calls [GetQueryResults](https://docs.aws.amazon.com/athena/latest/APIReference/API_GetQueryResults.html) with `QueryResultType: DATA_ROWS`.
Each result page therefore performs two reads and rechecks the same configured scope.
`maxResults` is from 1 to 1,000; continue using opaque `nextToken` with the same execution and connection.
Results never reexecute SQL, poll for completion or download a result file.
Queued/running/failed/cancelled executions return `aws-athena-query-not-succeeded`; partial S3 output from an unsuccessful query is not presented as a successful result.

The native column metadata and ordered `Rows[].Data[]` structure are preserved.
`VarCharValue` stays a string, including high-precision decimal values; an absent value remains an absent value rather than becoming an empty string or zero.
The operation does not remove or invent a header row, pivot cells into objects, deduplicate column names or coerce numeric/date types.
Result cells are the approved query's business data and are not rewritten by generic privacy projection.
Do not approve a query ID whose results the connected Data App should not expose.

## Protocol, failures and verification

The official [regional endpoint table](https://docs.aws.amazon.com/general/latest/gr/athena.html) and [AWS SDK service model](https://github.com/boto/botocore/blob/develop/botocore/data/athena/2017-05-18/service-2.json) establish API version `2017-05-18`, JSON protocol 1.1 and target prefix `AmazonAthena`.
Requests use POST `/`, `application/x-amz-json-1.1` and fixed `X-Amz-Target` actions, with SigV4 service `athena` in the same region.
The shared signer supplies signed headers/session credentials; the package never signs or accepts caller-supplied Authorization.
Each response is bounded to 8 MiB.
HTTP 429 and modeled HTTP400 throttles surface explicit no-replay errors; permission/request failures preserve upstream HTTP status without arbitrary provider text.
There is no automatic paging or request replay, and reads can still incur retrieval, storage or key-service charges.

`node --test test/aws-athena.test.ts` checks templates/discovery, exact AWS JSON requests, approved IDs, namespace checks, batch partial failures, status gating, string/null-cell preservation and throttle/request failures with synthetic responses.
Shared SigV4/custody/router tests separately establish actual signing and bound-origin enforcement.
No AWS account, live query, key, result bucket or charge was used for these provider tests.
