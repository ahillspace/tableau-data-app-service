# Salesforce Data 360 Direct API reporting

The independent `salesforce-data360` package uses the tenant-specific Data Cloud/Data 360 Direct API, not Salesforce core REST or Marketing Cloud Engagement.
Its three operations are `salesforce-data360.entities.list`, `salesforce-data360.entity.get` and `salesforce-data360.query.run-report`.
Every binding fixes an exact `apiOrigin` copied from the provisioned Data 360 tenant, with HTTPS and the `.c360a.salesforce.com` suffix.
No host is synthesized from the Salesforce org name, no returned URL is followed by package code, and core `.my.salesforce.com` origins are rejected as business API hosts.
Government/custom/internal-development domains are not supported by this adapter.
For a sandbox, use the actual provisioned endpoint if it meets the same verified suffix; do not guess a sandbox hostname.

## Credential modes and trust boundary

The `salesforce-data360-token` preset is explicitly a preissued Data 360 bearer-token import.
Seal a token already obtained through the documented Data 360 exchange, not an ordinary Salesforce core access token.
This static mode has no automatic renewal; replace the saved token through normal authorized credential custody before expiry.
A 401 does not cause fallback to a core token or a different tenant.

The `salesforce-data360` preset supports renewable server-side JWT bearer acquisition with a second, distinct Data 360 token exchange.
Configure the exact Salesforce MyDomain token endpoint and matching `dataCloudExchange.salesforceOrigin`, and supply the preauthorized app consumer key, integration-user subject and RSA private key through the normal sealed JWT credential.
The JWT uses RS256 and a 180-second assertion lifetime.
Its audience must match the operator-verified Salesforce authorization audience; the preset uses the same exact MyDomain as its endpoint, while Salesforce also documents the production/sandbox authorization audiences where appropriate.
Do not confuse the assertion audience with the tenant-specific Data 360 business API origin.
Approve only `api` and `cdp_query_api` for the dedicated app/user as needed, with Data 360 licensing, roles/data-space access and preauthorization configured in Salesforce.
These are Salesforce administrator-configured app/user grants, not scopes requested or attested by this JWT exchange.
The preset therefore keeps TDAS `scopes: []` and does not report those permissions as granted.
No profile-write, ingestion, activation or administrative scopes are needed for these reporting operations.

The renewable wire has two grants:

1. A signed JWT bearer assertion is exchanged at the fixed Salesforce `/services/oauth2/token` endpoint for a core Salesforce token.
2. The core token is sent only to the fixed MyDomain `/services/a360/token` endpoint as form `grant_type=urn:salesforce:grant-type:external:cdp`, `subject_token=<CORE_TOKEN>`, `subject_token_type=urn:ietf:params:oauth:token-type:access_token`.

The second response's `access_token` and `expires_in` are the final credential and renewal deadline.
Only that final bearer is used for the pinned Data 360 API origin.
Core/final instance URL equality and allowed-origin checks belong to the shared acquisition layer; unexpected origins fail instead of becoming dynamic destinations.
Both token stages remain inside sealed service custody, with no tokens or private keys in inputs, output, logs or package fixtures.
Salesforce's current auth prose requires the `c360a.salesforce.com` endpoint structure, although its code sample still contains an obsolete internal-development absolute URL; that sample host is deliberately not accepted.

## Metadata and bounded query results

`entities.list` calls `GET /api/v1/metadataEntities` with optional native entity type/category filters and returns at most 5000 projected entity descriptors.
The native endpoint returns the entire catalog with `done:true`; an unexpected partial response fails rather than inventing a continuation scheme.
`entity.get` fixes one identifier-safe `entityName` in its operator binding and calls `GET /api/v1/metadata/?entityName=...`.
It returns names/types/display names/key qualifiers for at most 1000 fields and a `found` flag; it does not expose entity record values, arbitrary relationship payloads or links.

`query.run-report` has empty caller input.
The operator binds one identifier-safe entity name, 1-50 unique column API names and `maxRows` 1-5000 (default 1000).
The adapter generates only `SELECT "boundColumn", ... FROM "boundEntity" LIMIT boundRows` and posts it to `/api/v2/query`.
Identifiers cannot contain quoting, whitespace, dots, operators, comments or SQL statements.
There is no caller SQL, join, filter expression, DDL/DML, export, ingestion or query-cancellation interface.
The operation can consume query capacity/credits when deliberately invoked; no live or billable query was made during development.
LIMIT bounds returned rows, not the work scanned or the resulting credit consumption.

The result preserves native query identity, start/end timestamps, field SQL type/type code/order metadata, row count and only the selected scalar columns.
Unexpected extra columns are omitted; missing selected columns, unsafe integer values, unsupported nested values, mismatched row counts and excess rows fail explicitly.
String decimal/date values remain strings; native fractional JSON numbers retain their ordinary JSON-number precision, not an invented arbitrary-precision guarantee.
The shared response limit is 8 MiB, and there is no local truncation of a successful page.

The currently documented Direct Query v2 API is a legacy interface; Salesforce recommends newer Connect REST Query services for new general-purpose query integrations.
This package deliberately implements the documented Direct API surface compatible with the exchanged tenant token and does not claim to implement newer core-host Query services.
Query v2 may return its first native batch with `done:false` even under a generated LIMIT.
Such a result is explicitly `partial:true`, preserves `nextBatchId` as provider-authorized cursor metadata, and sets `continuationSupported:false`.
No operation accepts caller-provided query/batch IDs or raw continuation handles in this release.
A caller-selected cursor is not proof that data originated from the bound entity/query; secure cross-viewer continuation and connection-reauthorization handling require a separate capability.
For native clients outside this package, Salesforce documents a one-hour completion window and a maximum three-minute interval between v2 batches; those constraints do not authorize token forwarding or arbitrary cursor use here.

When parsing/projection fails after a valid response exposes an identity, errors retain the confirmed `queryId` preferentially, or the native batch ID if no query ID is available.
Malformed JSON without a recoverable identity remains an uncertain outcome; the service never invents a query ID or replays the query.
Safe HTTP 429 Retry-After seconds propagate without automatic retry, and 403 remains permission denial.
Tests use synthetic metadata/results to verify fixed SQL, projections, partial-state markers, confirmed identities, host constraints and rate/permission failures.
No live tenant, record, ingestion or billable read was used.

Sources: [Direct API authentication/exchange](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-direct-api-connected-app.html), [JWT authorization audiences](https://developer.salesforce.com/docs/platform/sfdx-setup/guide/sfdx-dev-cli-env-variables.html), [entity catalog](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-api-v1-metadata-entities.html), [field metadata](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-api-v1-metadata.html), [Direct Query v2](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-api-query-v2.html), and [legacy API status/batch limits](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-api-queryservices-legacy.html).
