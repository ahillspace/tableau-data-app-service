# Dremio Software fixed warehouse reports

`dremioProvider` exposes dremio.jobs.submit, dremio.jobs.status and dremio.jobs.results.
The `dremio-access-token` template targets Dremio Software's public v3 HTTP API, with a reserved `https://tenant.invalid/api/v3` placeholder.
Replace it with one exact trusted HTTPS coordinator API base and bind the identical apiBase in operation settings.
A reverse-proxy prefix is permitted before `/api/v3`.
Use a valid Dremio OAuth access token or PAT as a sealed static bearer credential; this template does not implement token issuance or refresh.
Dremio's current documentation treats access tokens as Bearer tokens; it does not require forwarding passwords or using internal v2 login endpoints.
See [v3 base and authentication](https://docs.dremio.com/current/reference/api/).

This template does not target Dremio Cloud's distinct `/v0/projects/{projectId}` routes.
Those routes and their project/region authority require a separate connection definition and workflow review.
No arbitrary cluster host, URL credentials, query-string secret or viewer-supplied SQL is accepted.
Private network access remains subject to the service's configured destination policy.

Configure reports with an ID, relation path components, selected columns, typed equality parameters and maxRows 1-10,000.
The package generates one SELECT with quoted identifiers, optional equality predicates and an explicit LIMIT.
It does not accept a SQL string, joins, functions, expressions, comments, multi-statements, DDL, DML, session commands or administration paths.
For richer reports, expose a reviewed read-only database view and select its business columns.
The shared literal builder escapes string quotes and requires exactly the configured parameter names/types; it does not claim to be a general prepared-statement engine.
Integer JSON numbers must be within the safe JSON number range of -9007199254740991 to 9007199254740991.
Integer numbers outside this range are rejected before submission to avoid changing the equality filter.
To submit an exact string such as `"9007199254740993"`, configure the report parameter with `type:"string"`.
A string value does not satisfy a parameter configured with `type:"number"`.
Use a warehouse identity restricted to read-only approved views/tables, because named report restrictions are not a substitute for database roles or native API policy.

For example, configure `{id:"sales", relation:["business","sales"], columns:["region","total"], parameters:[{name:"region",column:"region",type:"string"}], maxRows:1000}`.
Submit `{reportId:"sales", parameters:{region:"West"}}`.
The generated statement is `SELECT "region", "total" FROM "business"."sales" WHERE "region" = 'West' LIMIT 1000`.
Identifiers are intentionally limited to simple ASCII names; complex catalog/table names should be exposed under a reporting-friendly view name.

Submit posts `{sql}` to `/sql` and returns a confirmed jobId with outcome submitted.
It does not assume that submission completed the query.
Status reads `/job/{jobId}` once and distinguishes pending, complete, failed and cancelled states.
Error text, SQL text, queue configuration and reflection details are omitted.
Results first checks the job state and only reads `/job/{jobId}/results` for a completed job.
See [SQL submission](https://docs.dremio.com/current/reference/api/sql/) and [job states](https://docs.dremio.com/current/reference/api/job/).

Result input includes reportId, jobId, offset and limit 1-500, with the report's total row bound enforced.
The response preserves schema name/type metadata, rowCount, one bounded page and candidate nextOffset.
Only the configured column names/order and scalar values are accepted.
Complex structures and unsafe integer JSON numbers fail instead of silently losing precision; use reviewed views with string casts for exact large integer/decimal values where appropriate.
No missing values are converted to zero.
See [job-result schema and paging limits](https://docs.dremio.com/current/reference/api/job/job-results/).

Carry the confirmed job ID returned by submit into later operations and keep report settings unchanged throughout the lifecycle.
These operations are stateless: a job ID is not a signed capability proving it originated from a particular report invocation.
The application must associate handles with its caller's connection and report context, and Dremio enforces actual read authority.
Column/row checks reject obvious mismatches but do not prove arbitrary existing jobs have identical SQL.
The generated SELECT has no automatic ORDER BY, and independent submissions need not return the same first rows.
Paging reads the selected completed job's result set rather than submitting again.

No automatic polling, retries or resubmission occurs.
Transport errors may leave submission outcome unknown, so inspect Dremio before rerunning a POST.
Errors after a known job retain its ID in confirmedResource, with safe HTTP/429 retry metadata when available.
Result validation checks configured columns, supported scalar values, local row bounds and page consistency with Dremio's reported rowCount.
An empty page before the reported end or returned rows beyond it fails with the confirmed job ID.
These consistency checks do not independently prove the reported total cardinality.
Bodies are capped at 8 MiB; local output bounds do not guarantee a cheap warehouse scan, so use server workload limits as well.
No catalog administration, dataset writes, cancellation or outside-recipient export is implemented.

`test/dremio.test.ts` contains synthetic registered-template tests covering all lifecycle paths, generated SQL and quote escaping, typed parameters, final/pending states, schema/precision failures, contradictory page cardinality, empty/exhausted results and confirmed-job recovery.
No live Dremio token, warehouse query or tenant data was used.
