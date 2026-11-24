# Amazon Redshift Data API reporting

`awsredshiftdataProvider` reads database metadata and results of existing, explicitly allowlisted Redshift Data API statements.
It exposes no ExecuteStatement, BatchExecuteStatement, cancel, SQL input or implicit query creation operation.
The `aws-redshift-data` template pins `https://redshift-data.us-east-1.amazonaws.com` and SigV4 service `redshift-data` in that region.
Seal AWS access key ID, secret access key and optional STS session token with the existing AWS static credential interface.
Static STS credentials expire and are not refreshed or assumed automatically.
Choose personal or deliberately shared ownership according to the IAM principal/app-audience boundary.
The supported commercial regions are us-east-1, us-east-2, us-west-1, us-west-2, eu-west-1 and eu-central-1; saved host, signer region and binding region must match.

Binding options fix `{region, target, database, schema, statementIds, maxRows?, maxColumns?}`.
Use `target:{kind:"workgroup",name:"your-workgroup"}` or `target:{kind:"cluster",name:"your-cluster",dbUser?:"approved_database_user"}`.
`statementIds` is a list of 1-50 existing IDs whose SQL, source data and audience have been reviewed by the operator outside this package.
Identifiers in guide calls below are structural fixtures and must be replaced with actual reviewed statement IDs.
Do not list IDs automatically and assume that visibility authorizes publishing their data.

| Operation | Behavior |
| --- | --- |
| `aws-redshift-data.tables.list` | One fixed-database table page, locally filtered to the exact configured schema |
| `aws-redshift-data.table.describe` | One literal fixed-schema table's column metadata page, excluding defaults |
| `aws-redshift-data.statement.get` | Verified allowlisted statement identity/status and selected metrics, excluding SQL/secrets/raw errors |
| `aws-redshift-data.results.get` | Reverify statement scope, then at most one JSON result page with explicit typed cells |

```ts
const tables = await service.capability("aws-redshift-data", "aws-redshift-data.tables.list", {limit:25});
const columns = await service.capability("aws-redshift-data", "aws-redshift-data.table.describe", {
  table:"reporting", limit:25,
});
const result = await service.capability("aws-redshift-data", "aws-redshift-data.results.get", {
  statementId: operatorReviewedStatementId,
});
```

The [ListTables authentication contract](https://docs.aws.amazon.com/redshift-data/latest/APIReference/API_ListTables.html) distinguishes temporary database credentials from Secrets Manager credentials.
This preset uses IAM-derived temporary database authority for metadata operations, without embedding a database password or Secrets Manager value.
Serverless requires the applicable `redshift-serverless:GetCredentials` authority; a cluster without dbUser uses IAM identity and `redshift:GetClusterCredentialsWithIAM`, while an explicit dbUser uses `redshift:GetClusterCredentials`.
Also grant only the required `redshift-data:ListTables`, `DescribeTable`, `DescribeStatement` and `GetStatementResult` actions, with supported IAM conditions/resource restrictions and database permissions.
Result visibility follows the Data API's statement-owner/role authorization rules, not possession of an ID alone.
This package does not acquire IAM Identity Center sessions, assume roles, or configure a Secrets Manager authentication path.

The [DescribeStatement response](https://docs.aws.amazon.com/redshift-data/latest/APIReference/API_DescribeStatement.html) proves statement ID, cluster or workgroup, database and status, but does not prove the SQL's schema/search_path lineage.
Every statement/result operation checks the ID allowlist and exact configured target/database before returning data.
Every result page repeats that verification rather than trusting a previously checked ID or continuation token.
Returned nonempty column schema names must match the configured schema.
Blank schema provenance on expression/aggregate columns is preserved as `schemaProvenance:"partial"` and `columnsWithUnknownSchema`, not represented as proof that all SQL accessed only that schema.
Even populated column metadata cannot prove every source read by joins/functions or cross-database SQL.
The reviewed statement allowlist, IAM/database authority and operator review remain the actual source-data boundary.
The package does not parse SQL or claim to derive a safe query from returned QueryString.

Pending, failed/aborted, no-result-set, missing result-set metadata and CSV-format statements retain their verified identity/status with `result:null` and explicit `availability`.
Raw SQL, query parameters, secret ARN, database username, session ID and error text are omitted; `hasError` preserves whether an error was reported.
A failed statement is not returned as a successful empty table, and no polling/retry is automatic.
The [GetStatementResult reference](https://docs.aws.amazon.com/redshift-data/latest/APIReference/API_GetStatementResult.html) retrieves cached JSON results, while CSV result transport is a different operation and is not followed here.
The [management guide](https://docs.aws.amazon.com/redshift/latest/mgmt/data-api.html) documents a maximum cached-result lifetime of 24 hours; expired results require deliberate upstream preparation, not an automatic rerun.

The [Field union](https://docs.aws.amazon.com/redshift-data/latest/APIReference/API_Field.html) becomes cells of kind `null`, `boolean`, `long`, `double`, `string` or `blob-base64`.
Rows remain positional arrays aligned with columns, so duplicate labels cannot silently overwrite each other.
Numeric/decimal strings remain strings, NULL remains distinct from an empty string, and blobs remain base64 without execution or URL following.
Long integers outside JavaScript's safe integer range fail instead of returning rounded financial/identity values; use deliberately cast textual values in the operator-prepared upstream report when needed.
Double values retain floating-point semantics; no currency or decimal scale is invented from `isCurrency` alone.
Column type/precision/scale/nullability metadata remain available for interpretation.

Metadata limit is 1-100 and uses the service's opaque nextToken under the same fixed target/database/schema/table context.
ListTables' SchemaPattern is a vendor pattern, so returned metadata is additionally filtered to the literal configured schema; a page can therefore be empty yet still have a next token.
Result pages use the returned nextToken with the same reviewed statement ID and binding.
GetStatementResult has no caller MaxResults parameter: `maxRows` (default 1,000, at most 10,000), `maxColumns` (default 100, at most 200) and the 8 MiB decoded-byte ceiling are validation bounds, not server-side pagination controls.
An oversized upstream result page fails explicitly without truncating rows or inventing a subpage cursor.
No continuation token is automatically followed or treated as a private session credential, and repeated immediate tokens fail.
Metadata/status calls use one POST; normal available-result calls use DescribeStatement plus GetStatementResult, at most two POSTs per invocation.
Native AWS JSON access under the same saved regional definition requires independent IAM, action, data and projection review; the named allowlist is not a replacement for IAM restrictions.

Official API references and current botocore models verified `RedshiftData` targets, JSON 1.1 and typed fields.
Four fixture tests cover both target modes, metadata, every cell family, statement identity/status outcomes, schema provenance, decimal preservation, scope mismatches, unsafe long/ambiguous cells and throttling.
No real AWS credentials, cluster/workgroup request, SQL execution, paid query or external write was used.
