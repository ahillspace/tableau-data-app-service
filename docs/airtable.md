# Airtable data workflows

The `airtable` template uses a sealed personal access token and the fixed `https://api.airtable.com/v0` host.
The `airtableProvider` package supplies ten opt-in named operations for base and table discovery, bounded record reads and explicit record writes.
It does not change PAT scopes, add resources to the token or grant Airtable permissions.

## Connect a scoped token

Create a PAT in [Airtable's token settings](https://airtable.com/create/tokens), following the [official PAT guide](https://airtable.com/developers/web/guides/personal-access-tokens).
Grant only the scopes needed for the attached operations: `schema.bases:read` for metadata, `data.records:read` for records and `data.records:write` for mutations.
Limit token resources to the bases or workspaces the app needs.
The token's owner's Airtable permissions also apply.
Definition `scopes` do not acquire or widen scopes for a static token.

Create a definition from the `airtable` catalog template, select its audience and attach only the named operations the app needs.
The template defaults to personal ownership, so each viewer connects their own token through TDAS's write-only credential API.
Operators may choose shared ownership for an operator-controlled internal integration.
TDAS seals the PAT and injects it into the provider's authorization header; the Data App never receives that stored token.
Airtable recommends OAuth for integrations that let unrelated users authorize third-party access; this PAT template is intended for integrations controlled by the token owner or their organization.

## Operations

| Operation | Behavior |
| --- | --- |
| `airtable.bases.list` | Lists accessible bases, up to 1000 per provider page; accepts an opaque `offset`. |
| `airtable.tables.list` | Gets base table, field and view schema; optionally includes visible field IDs. |
| `airtable.records.list` | Reads one page of 1-100 records with explicit formula, view, sort, field selection and offset. |
| `airtable.records.get` | Gets one explicit record ID. |
| `airtable.records.create` | Creates one record with explicit cell values. |
| `airtable.records.update` | Patches one record, leaving unspecified cells unchanged. |
| `airtable.records.delete` | Deletes one explicit record ID. |
| `airtable.records.create-batch` | Creates 1-10 records in one upstream call. |
| `airtable.records.update-batch` | Patches 1-10 distinct explicit record IDs in one upstream call. |
| `airtable.records.delete-batch` | Deletes 1-10 distinct explicit record IDs in one upstream call. |

Record operations require `baseId` and `tableIdOrName`; single existing-record operations also require `recordId`.
Prefer stable table IDs over table names when schemas can be renamed.
Identifiers are encoded as path segments, and caller-supplied tokens, headers, destinations and arbitrary verbs are rejected.
No schema mutation, destructive PUT replacement, upsert, token administration, binary upload or multi-call orchestration is provided by this package.

## Read a filtered page

```ts
const page = await service.capability("airtable", "airtable.records.list", {
  baseId: "appExample",
  tableIdOrName: "tblExample",
  pageSize: 50,
  view: "Open tasks",
  fields: ["Name", "Owner", "Status"],
  filterByFormula: "{Status}='Open'",
  sort: [{ field: "Name", direction: "asc" }],
});
```

The provider's [list endpoint](https://airtable.com/developers/web/api/list-records) returns native `records` and an optional `offset`.
Pass the offset unchanged in the next call with the same base, table and query settings.
No automatic pagination occurs, and `maxRecords` does not make TDAS fetch additional pages.
The implementation always uses the documented POST `listRecords` form so longer encoded formulas do not hit the GET URL-length limit.
Formula text is passed explicitly without interpolation or rewriting; validate any app-built formula against the selected base's field names and desired logic.

A view filters records and provides default ordering, but does not hide fields from the API response.
Use `fields` to request a subset of cells.
Sort settings override view order; without view or sort, order is arbitrary.
Airtable omits empty cells from responses, including values represented as empty strings, empty arrays or false, so missing fields do not establish that the schema lacks those fields.
The named result preserves native optional fields and cell shapes rather than filling absent cells.
When `cellFormat` is `string`, both `timeZone` and `userLocale` are required; formatted strings are presentation data and may change format.

The [single-record endpoint](https://airtable.com/developers/web/api/get-record) can perform a base-wide lookup when the record is not in the specified table.
Do not treat `tableIdOrName` in a record-get call as a table-level authorization boundary.

## Write explicit cells

```ts
await service.capability("airtable", "airtable.records.update-batch", {
  baseId: "appExample",
  tableIdOrName: "tblExample",
  records: [
    { id: "recExample", fields: { Status: "Reviewed", LinkedTasks: [] } },
  ],
  typecast: false,
});
```

Field keys may be names or IDs, and cell values retain Airtable's native JSON representations.
Schema-specific cell validation, permissions and computed-field restrictions remain Airtable's responsibility.
`typecast` is optional and never enabled automatically; Airtable's default disables best-effort conversion.
Explicitly enabling it requests Airtable's conversion behavior, which can have field-type-specific effects.
PATCH operations preserve omitted cells; explicit nulls or empty arrays are forwarded unchanged for provider-defined clearing behavior.
`returnFieldsByFieldId` requests field IDs as output keys when supported.

Batches are bounded to the provider's ten-record limit and sent once, without splitting, retrying or silently dropping records.
Inspect returned IDs and provider `details`, including partial-success or restricted-cell information, before claiming every cell was written.
The package preserves those details and confirmed records.
Deletion returns the provider's explicit `deleted: true` acknowledgement, either directly or inside the native batch `records` array.
After an uncertain transport outcome, reconcile existing records before resubmitting a create request.

## Rate limits and errors

Airtable documents [five requests per second per base and fifty per second per PAT owner or service account](https://airtable.com/developers/web/api/rate-limits).
A 429 becomes `airtable-rate-limited` with a safe wait hint of at least thirty seconds, or a longer valid provider `Retry-After` delay in seconds or HTTP-date form.
TDAS never retries the business request or adds a rate scheduler.
Monthly plan limits may also produce 429, so waiting is not a guarantee that another request will succeed.
HTTP errors become `airtable-http-error` without reflecting raw provider diagnostics or cell values.
Unexpected, malformed and oversized responses become `airtable-invalid-response` or `airtable-response-too-large`.
Named JSON responses are capped at 8 MiB.

The shared `upstream` outcome indicates whether the provider request may have been sent.
It does not establish that repeating a mutation is safe.
Discovery and schemas show named-operation input requirements; they do not prove the connected PAT can access every selected base or write every field.

## Evidence and verification

The package follows Airtable's official contracts for [base listing](https://airtable.com/developers/web/api/list-bases), [table schema](https://airtable.com/developers/web/api/get-base-schema), [record creation](https://airtable.com/developers/web/api/create-records), [single updates](https://airtable.com/developers/web/api/update-record), [batch updates](https://airtable.com/developers/web/api/update-multiple-records), [single deletion](https://airtable.com/developers/web/api/delete-record), and [batch deletion](https://airtable.com/developers/web/api/delete-multiple-records).
Batch sizing and plan-related limits are also described in [Airtable's API limit guide](https://support.airtable.com/articles/7735693959-managing-api-call-limits-in-airtable).
Focused tests verify template and descriptor installation, strict inputs, native pagination, formula and sort payloads, path encoding, record formats, mutation bodies, batch limits, rate hints and credential-safe failures with synthetic responses.
No live Airtable credential, authenticated call or mutation was used for verification.
