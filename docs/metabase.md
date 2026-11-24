# Metabase saved-report data

The `metabase` package reads BI content metadata and explicitly executes operator-approved saved questions/models.
It does not accept SQL, MBQL, dataset overrides, database connection details, actions or content mutations.

## Setup and API compatibility

Use `metabase-api-key` with a static API key on `X-API-Key`.
Metabase assigns each key a group and the key inherits that group's permissions; use a group with only the intended collection/data access.
The [official API-key guide](https://www.metabase.com/docs/latest/people-and-groups/api-keys) documents creation, regeneration, group membership and header placement.
Key creation/deletion and group administration are outside these workflows.
Do not substitute a browser session, embedded/public link or a database credential into this template.

Replace the reserved `https://tenant.invalid/api` base with the exact trusted Metabase instance API base before credentials are entered.
Set operation `apiBase` to the identical value; fixed path prefixes are supported, but the base must end in `/api` and contain no credentials, query, fragment or wildcard.
The router enforces the saved host/base, so an operation option cannot send the API key to another tenant.
Cloud and self-hosted instances use their actual deployment base; no global or regional hostname is invented.
Private hosts require operator authorization and reachable networking.

Configure `queryCardIds` to the specific saved cards approved for execution, for example `{ "apiBase": "https://tenant.invalid/api", "queryCardIds": [1] }` with the real configured base.
The default is an empty list, which allows metadata reads but denies named card execution before any upstream request.
This is a named-workflow restriction; native requests still carry the broader saved base and key's actual group authority.
The instance must have API-key support and the endpoint/response contracts described here.
Metabase explicitly [does not version its API](https://www.metabase.com/docs/latest/api); inspect your instance's `/api/docs` and changelog when upgrading.
The implementation was checked against the [current official OpenAPI](https://www.metabase.com/docs/latest/api.json), not a promise of compatibility with every old or future release.

## Named operations

| Operation | Request under `/api` | Result |
| --- | --- | --- |
| `metabase.collections.list` | `GET /collection` | Visible collection identity/description/archival and optional write indication. |
| `metabase.collections.items` | `GET /collection/{collectionId}/items` | Projected item metadata and native total/limit/offset evidence. |
| `metabase.cards.get` | `GET /card/{cardId}` | Saved-question/model identity and display metadata. |
| `metabase.dashboards.get` | `GET /dashboard/{dashboardId}` | Dashboard identity and compact card/layout references. |
| `metabase.cards.query` | `POST /card/{cardId}/query` | Selected saved-card execution with native rows/column metadata and query outcome. |

Identifiers accept positive safe integers and the current documented 21-character entity-ID format.
No arbitrary path/URL selector is accepted.
The collection list excludes other users' personal collections and optionally selects archived collections.
Collection item filters include text `q`, archived and a restricted set of models, defaulting to cards/dashboards with name ordering.
The current endpoint docs expose total/limit/offset in the response but do not document explicit limit/offset parameters in this inspected contract; the helper preserves that evidence without inventing a cursor or promising automatic traversal.
Use a separately verified native endpoint contract if deployment-specific inventory pagination is required.
Collection/inventory responses are bounded locally at 1,000 items and 8 MiB, failing rather than silently truncating larger responses.

Metadata projection omits SQL/MBQL `dataset_query`, parameter defaults, database configuration, visualization settings, user details and embedded card text/query payloads.
Dashboard references do not execute every card automatically or claim to reproduce the rendered dashboard.
Read access and key group permissions determine which collections/cards appear; empty visibility is not proof that content does not exist.

## Saved-card execution and result meaning

Call `metabase.cards.query` with an approved `cardId` and optional parameter list containing id, optional type and value.
For example, `{ "cardId": 1, "parameters": [{ "id": "period", "value": "2026-01" }] }` must use an actual configured saved-card parameter ID/type contract.
The endpoint accepts those parameter objects according to the current OpenAPI; more complex deployment-specific target mappings remain a native API concern.
Parameter JSON is bounded at 64 KiB and no dataset or arbitrary query override is accepted.
The helper always sends `ignore_cache: false`, using the normal provider cache policy rather than silently forcing fresh expensive execution.
A POST can execute an underlying saved query and consume data-source resources, even though this helper does not edit BI content or records.
Run only saved questions approved for the intended reporting purpose and backed by appropriate database permissions.

Successful completed queries return `outcome: success` with selected column metadata and rows, preserving cell JSON types and nulls.
The reader supports at most 10,000 rows and 500 columns per bounded response; it rejects excess/malformed rows rather than slicing a result silently.
Column and row widths must agree.
Native `rows_truncated` evidence is retained and changes outcome to partial when truthy.
The returned rowCount is native row_count when present, not a fabricated total count of the full underlying dataset.
If truncation evidence is absent, success describes the returned execution, not proof of a complete data-source export.
Cached indication is retained when supplied, and the helper does not infer cache age or a common snapshot across cards.

A successful HTTP response whose query status is not completed becomes an explicit error outcome with safe METABASE_QUERY_FAILED, without copying raw database/error text.
HTTP failures remain safe errors; 429 becomes metabase-rate-limited with a valid Retry-After hint, without replay.
Malformed successful metadata/results use metabase-invalid-response.
The shared JSON reader bounds response bytes to 8 MiB.
No automatic retries, result pagination, repeated execution, task polling or database mutation is inferred.
The API's [changelog](https://www.metabase.com/docs/latest/developers-guide/api-changelog) specifically warns that query representations change and that MBQL editing/introspection is not a stable public contract; these helpers deliberately avoid it.

## Native access and evidence

Native requests can use wider documented reads within the exact saved base and key authority, with their own version, privacy and response contracts.
No password-login/session minting, SQL runner, action execution, database administration or full report export endpoint is supplied as a named operation.
A configured template does not verify the installed Metabase edition/version, API-key validity, collection/data visibility or query cost.

`test/metabase.test.ts` resolves all five operations through the real registry and validated template with synthetic responses.
It verifies exact paths, API-key placement, saved-card allowlisting, cache/parameter body, metadata projection, explicit HTTP200 query failures, truncation outcomes, unsafe input/destination rejection and safe single-attempt HTTP/429/malformed failures.
Run `node --test test/metabase.test.ts` and `npm run typecheck`.
No live tenant, database, key, saved question, dashboard execution or private data was used.
