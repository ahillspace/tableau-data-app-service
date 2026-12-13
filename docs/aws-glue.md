# AWS Glue Data Catalog reporting

`awsglueProvider` reads catalog, schema, job-run and existing quality-result metadata through AWS Glue's regional JSON API.
The `aws-glue` template pins `https://glue.us-east-1.amazonaws.com` and SigV4 service `glue` in that same region.
Seal AWS access key ID, secret access key and optional STS session token through the existing AWS static credential interface.
No key, session token, connection password or OAuth secret belongs in a binding or Data App source.
Temporary credentials expire; this static preset does not assume a role or refresh STS credentials automatically.
The package supports the explicit commercial regions us-east-1, us-east-2, us-west-1, us-west-2, eu-west-1 and eu-central-1.
Change the saved regional host, placement region and binding region consistently; native signing/allowlisting checks service/region authority.
Shared ownership deliberately shares that IAM principal's reporting authority with authorized viewers; use personal connections when required.

Bind with `{region, catalogId, database, jobName?, qualityTable?}`.
`catalogId` is the fixed 12-digit AWS account/root catalog identifier, and `database` fixes the table namespace.
`jobName` is required for job-run metadata and `qualityTable` is required for quality reads.
Their operation contracts require these settings when a binding is saved; existing incomplete bindings are unavailable until corrected.
Catalog, database and table reads require neither setting.
The root catalog list can show child catalogs; traversing arbitrary hierarchical/federated catalog IDs is not exposed as a caller input.
Actual access remains subject to IAM, resource policies and Lake Formation, not the mere presence of a catalog ID.

| Operation | Projection |
| --- | --- |
| `aws-glue.catalogs.list` | Child catalog name/ID/create/update times below the fixed root |
| `aws-glue.databases.list` | Names-only database page in the fixed catalog |
| `aws-glue.tables.list` | Names/types-only page in the fixed database |
| `aws-glue.table.get` | Column/partition-key types and table version/timing flags |
| `aws-glue.job-runs.list` | Fixed job's run IDs/states/times/capacity, without arguments/log/error text |
| `aws-glue.quality.results.list` | Existing evaluation identities for the fixed catalog/database/table |
| `aws-glue.quality.result.get` | Existing evaluation score and ordered rule-status projection verified against that table |

```ts
const databases = await service.capability("aws-glue", "aws-glue.databases.list", {limit:25});
const tables = await service.capability("aws-glue", "aws-glue.tables.list", {limit:25});
const table = await service.capability("aws-glue", "aws-glue.table.get", {table:"reporting"});
const runs = await service.capability("aws-glue", "aws-glue.job-runs.list", {limit:25});
const evaluations = await service.capability("aws-glue", "aws-glue.quality.results.list", {limit:25});
```

The [GetDatabases](https://docs.aws.amazon.com/glue/latest/webapi/API_GetDatabases.html) and [GetTable](https://docs.aws.amazon.com/glue/latest/webapi/API_GetTable.html) contracts establish catalog/database inputs and field/type metadata.
Use IAM read actions `glue:GetCatalogs`, `glue:GetDatabases`, `glue:GetTables` and `glue:GetTable` only where those operations are needed.
Job reporting separately needs `glue:GetJobRuns`; the [job-run reference](https://docs.aws.amazon.com/glue/latest/webapi/API_GetJobRuns.html) specifies newest-first ordering.
Quality reporting needs `glue:ListDataQualityResults` and/or `glue:GetDataQualityResult`, scoped according to AWS's supported resource/condition model.
No database contents are queried, no Glue job/crawler is started, and no quality rules are evaluated by these operations.
Their metadata may describe previously billed work, but the package does not launch it.
Catalog/table names, field definitions and job identities can still be sensitive organizational metadata; authorize the app audience accordingly.

Database/table list requests use documented `AttributesToGet` projections.
Detailed table output strips owner/creator fields, S3/storage locations, connection/SerDe parameters, table properties, view SQL and Iceberg metadata URLs.
Column comments and column-level parameters are also excluded.
Table/database/catalog identities returned when present are checked against the configured request context.
Job output strips job arguments, raw errors, execution-role policies, security configuration and log paths while retaining a confirmed failed/running state and run ID.
AWS JSON timestamps remain numeric epoch seconds, while ExecutionTime is seconds and DPUSeconds is a capacity-time quantity; do not mix those units or infer charges from them alone.

The [quality listing](https://docs.aws.amazon.com/glue/latest/webapi/API_ListDataQualityResults.html) request uses a fixed GlueTable data-source filter.
The [quality detail](https://docs.aws.amazon.com/glue/latest/webapi/API_GetDataQualityResult.html) response is checked against that catalog/database/table before returning a score between zero and one and rule PASS/FAIL/ERROR statuses.
Rule definitions/names, evaluation messages, evaluated SQL/metrics, observations and preprocessing queries are excluded from the projection.
A score is an existing evaluation's rule result, not a new validation or guarantee that today's dataset is complete/correct.
This subset supports the ordinary `DataSource.GlueTable` form; the newer DataQualityGlueTable preprocessing form and external/federated quality contexts require separate review and fail if they cannot satisfy this scope check.

List limit is 1-100, one upstream page per invocation.
Pass the returned opaque `NextToken` as `nextToken` under the same region/catalog/database/job/table binding and operation, keeping limit fixed.
No token implies ordinary page exhaustion, and an immediately repeated token fails instead of encouraging a loop.
No returned URI is followed, no automatic page crawl/retry occurs, and each decoded JSON response is capped at 8 MiB.
Changed permissions, expired credentials, HTTP errors, known HTTP-400 throttling, malformed metadata and scope mismatches fail explicitly.
Native AWS JSON reads use `service.fetch("aws-glue", "/", {method:"POST", headers:{"Content-Type":"application/x-amz-json-1.1", "X-Amz-Target":"AWSGlue.GetDatabases"}, body:JSON.stringify({CatalogId:operatorCatalogId,MaxResults:25,AttributesToGet:["NAME"]})})` against the saved region.
Native calls need their own projection/paging review and remain constrained by IAM and the service's signing policy; named database/job/table bindings do not rewrite IAM permissions.

Official AWS references and current botocore service models verified target prefix `AWSGlue`, JSON 1.1, inputs and response shapes.
Fixture tests cover all seven normal operations, binding contracts and availability, exact signed-wire requests, projection/redaction, scope checks, pagination and error handling.
No real AWS credentials, account request, data read, paid job or external write was used.
