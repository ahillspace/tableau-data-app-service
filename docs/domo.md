# Domo dataset reporting

The `domo` provider uses Domo's documented client-credentials grant and fixed `https://api.domo.com/v1/datasets` API base.
Create a dedicated client with only the `data` scope and seal its client secret through TDAS credential custody.
The `domo` preset requests `GET https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data` using HTTP Basic client authentication; it maps the returned access token and expiry into normal shared token custody.
The special `domo-identity` token transport keeps the client secret in the Authorization header, never in the URL.
This is the public Platform API, not an instance session cookie, developer token or Domo App Framework login.
The upstream `data` scope is broader than these named read operations; it is not claimed to be a read-only OAuth scope.
Apply the narrowest suitable Domo client-owner access and do not install native write bindings for a reporting-only definition.

| Operation | Behavior |
| --- | --- |
| `domo.datasets.list` | One metadata page, `limit` 1-50, `offset` and optional name substring. |
| `domo.datasets.get` | Metadata for a fixed operator-bound `datasetId`. |
| `domo.datasets.schema` | Native column names/types for that same fixed dataset identity. |
| `domo.datasets.read-report` | Complete bounded CSV export with operator-selected columns. |

List rows omit owner identity/contact information and all unknown metadata.
A full metadata page returns `nextOffset`; it may require an additional empty-page probe to establish completion because the upstream list returns no total/next token.
Dataset detail preserves the documented deleted marker; schema retrieval fails for deleted datasets rather than fabricating an empty schema.

Report bindings require `datasetId`, 1-100 unique `columns`, `maxRows` (default 1000, maximum 10000) and `maxBytes` (default 2 MiB, maximum 8 MiB).
Only a complete UTF-8 CSV with header is accepted from `GET /{datasetId}/data?includeHeader=true` under the fixed API base.
The existing bounded report parser handles quoted CSV and projects only the selected columns.
Every CSV cell remains a string, so decimal values and identifiers are not rounded or silently retyped.
Oversized data, too many rows, malformed CSV, missing/duplicate columns and partial/compressed responses fail without returning a truncated success.
The service requests identity encoding, does not fetch a returned URL, does not create a file, and does not buffer unbounded binary content.

This endpoint exports the entire dataset; it does not support a documented offset/limit projection of data rows.
Use a prefiltered small reporting dataset in Domo rather than exporting a large operational dataset and expecting the byte cap to behave like server-side pagination.
The result is dataset data, not rendered card/dashboard output, card filters, Beast Modes or a guarantee of viewer-specific row entitlements.
Verify Domo client-owner/PDP semantics for the exact reporting dataset and intended shared audience before connecting it.
No SQL query, import/update, PDP administration, dashboard session or external export-link call is implemented.

HTTP errors preserve upstream status and safe 429 Retry-After seconds without automatic retry or business replay.
Focused fixtures cover schema identity, metadata offsets, sensitive-extra projection, quoted CSV, row/byte bounds and rate/permission errors.
No real Domo account or records were contacted.

Sources: Domo's maintained official [authentication OpenAPI](https://github.com/DomoApps/domo-documentation-hub/blob/main/openapi/platform/authentication.yaml), [DataSet OpenAPI](https://github.com/DomoApps/domo-documentation-hub/blob/main/openapi/platform/dataset.yaml), and [API client management](https://domo-support.domo.com/minasan/s/article/000005240?language=en_US).
