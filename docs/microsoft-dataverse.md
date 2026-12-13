# Microsoft Dataverse custom reporting

The `microsoft-dataverse` package/preset reads one exact commercial Dataverse environment through Web API v9.2.
Replace the environment API base and matching Entra resource scope together, and replace the token authority's tenant/client placeholders.
The preset uses tenant-specific Entra client credentials with `https://YOUR_ORG.crm[REGION].dynamics.com/.default`.
Create a dedicated Dataverse application user and assign only the security role/read privileges needed for the selected reporting tables and metadata.
An Entra token alone is not a Dataverse table grant, and `.default` is not itself a read-only permission.
No application user, role, license or consent changes are performed by the package.

All bindings fix `environmentOrigin`; only exact commercial `ORG.crm[REGION].dynamics.com` HTTPS origins are accepted.
Custom/sovereign domains and arbitrary URL bases require separate evidence and are not accepted here.
The saved API host must be the same origin plus `/api/data/v9.2`.
No operation accepts caller OData, FetchXML, joins, expansions, mutation actions or contact/user identifiers.

| Operation | Purpose |
| --- | --- |
| `microsoft-dataverse.tables.list` | Project the table definition catalog: logical/schema/set/primary-ID names and custom-table flag. |
| `microsoft-dataverse.columns.list` | Bound logical table's column names/types/readability, not row values. |
| `microsoft-dataverse.rows.list` | One typed page from an operator-selected custom reporting entity set. |
| `microsoft-dataverse.rows.aggregate` | One fixed numeric sum/average/min/max using native OData aggregation. |

Metadata is unpaged in the documented API and is capped here at 10000 tables or 1000 columns, with the shared 8 MiB response cap.
Oversized results fail instead of being called complete after truncation.
Metadata can name standard tables, but the row/aggregate operations require a publisher-prefixed custom reporting entity-set name.
There are no built-in contacts, leads, users, accounts or customer-record operations.
Operators must ensure the selected custom report and projection contain only data appropriate for every viewer of the definition; a publisher prefix alone does not classify a column's sensitivity.

Row bindings require `entitySetName`, the UUID `primaryId` column, unique `columns` with explicit `kind` (`string`, `decimal`, `integer`, `boolean`), and `pageSize` 1-1000 (default 100).
The primary UUID must be included as a string column.
The adapter sends fixed `$select` and primary-ID ascending `$orderby` with `Prefer: odata.maxpagesize`, and accepts only a caller cursor for that exact resource/projection/order.
Dataverse doesn't support `$skip`; the service never invents offset pagination.
Native next-link query bytes are preserved, including the opaque XML paging cookie, rather than decoded/re-encoded for transport.
Keep the same binding/page size while continuing; changed host/table/query and repeated continuations fail.
No automatic traversal or cross-page snapshot guarantee is supplied.

Decimal and integer fields are returned as exact strings.
The bounded JSON decoder retains the runtime's original numeric token source until the declared column type is validated, preserving values such as `1234567890123456789.1234500` and Int64 values outside JavaScript's safe integer range.
It does not stringify an already-rounded JavaScript Number or claim that unsupported IEEE754 negotiation fixes the wire.
String, boolean and null values keep their native types; a missing field or incompatible declared type fails explicitly.
An unquoted numeric token cannot satisfy a string column, while numeric-looking quoted text remains a string.
Unknown/unselected fields and formatted annotations are omitted.
No currency/unit conversion is implied by an exact numeric string.

Aggregate bindings fix one numeric column and one of sum/average/min/max; caller input is empty.
The query is generated as `$apply=aggregate(boundColumn with boundMethod as report_result)` without caller expressions or grouping.
Dataverse aggregate evaluation supports up to 50000 input records; larger queries can fail upstream and are not silently replaced with a page-local estimate.
An aggregate result is an exact decimal string or native null, never a local sum of partial pages.
Use a suitable preaggregated reporting table for larger sources.

All operations are GET-only and use ordinary OData version headers.
Permission/metadata failures and HTTP 429 safe Retry-After seconds remain explicit without automatic replay or scope escalation.
Tests cover native schema, exact decimal/Int64 source tokens, fixed aggregate/query generation, opaque paging preservation and malicious/permission/rate boundaries.
No live environment, contact data or billable read was used.

Sources: [table metadata](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/use-web-api-metadata), [column definitions and unpaged metadata](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/query-metadata-web-api), [Entra/application-user API access](https://learn.microsoft.com/en-us/dynamics365/dynamics-365-activate/migrate-salesforce-to-dynamics-365-connect-dynamics), [native paging](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/query/page-results), and [aggregate expressions/limits](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/query/aggregate-data).
