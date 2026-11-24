# DataHub bounded dataset metadata

`datahubProvider` provides three read-only GraphQL operations for DataHub dataset discovery, schema metadata and immediate lineage.
Replace the `datahub` template's reserved `.invalid` origin with the exact approved HTTPS origin exposing `/api/graphql`.
Configure matching binding options `{origin, platformUrn, environment, datasetUrns, maxSchemaFields?}`.
For example, platformUrn can be `urn:li:dataPlatform:snowflake`, environment `PROD`, and datasetUrns an explicit list of approved dataset URNs on that platform/environment.
The configured origin has no path prefix, credentials or query; a deployment publishing GraphQL on another path needs a separately reviewed integration.
The native exact-origin allowlist remains the tenant boundary.

Seal a preissued DataHub Bearer access token through the static credential interface, never in a URL, binding option or Data App source.
Use a least-privilege service/user identity with the deployment's required dataset metadata and lineage view permissions.
Token issuance, expiry/rotation, server authentication and upstream authorization remain the operator's responsibility; this preset does not mint, renew or impersonate credentials.
There are no invented OAuth scope strings.
Shared ownership shares that selected identity's authority with authorized app viewers; use personal ownership for separate connections.
Named platform/URN restrictions do not rewrite the upstream identity's broader native authority.
A self-hosted installation must still meet the service's HTTPS and network policy; the package does not disable private-host or certificate checks.

| Operation | Result |
| --- | --- |
| `datahub.datasets.search` | One platform/environment-filtered dataset identity/platform page |
| `datahub.dataset.schema` | One approved dataset's selected field/type/nullability schema, locally paged |
| `datahub.lineage.page` | One approved dataset's direct upstream/downstream page, with scope exclusions and source filtering visible |

```ts
const found = await service.capability("datahub", "datahub.datasets.search", {
  text:"revenue", start:0, count:25,
});
const schema = await service.capability("datahub", "datahub.dataset.schema", {
  datasetUrn: approvedDatasetUrn, fieldOffset:0, fieldLimit:25,
});
const upstream = await service.capability("datahub", "datahub.lineage.page", {
  datasetUrn: approvedDatasetUrn, direction:"UPSTREAM", start:0, count:25,
});
```

The [GraphQL getting-started guide](https://docs.datahub.com/docs/api/graphql/getting-started) defines dataset lookup and search, while the [best-practices guide](https://docs.datahub.com/docs/api/graphql/graphql-best-practices) recommends narrow selection, bounded counts and avoiding deep nested queries.
The maintained [search SDL](https://github.com/datahub-project/datahub/blob/master/datahub-graphql-core/src/main/resources/search.graphql) and [entity SDL](https://github.com/datahub-project/datahub/blob/master/datahub-graphql-core/src/main/resources/entity.graphql) establish the operation/input/selection shapes used here.
The package has no raw GraphQL/field selection/advanced-filter input and exposes no mutations.
Search is always DATASET-only with fixed platform-URN and origin/environment filters.
Optional text is passed as an escaped quoted phrase, not injected into GraphQL source or combined with caller-supplied filters.
Search covers visible datasets under those fixed filters; schema and lineage additionally require the explicit approved datasetUrns list.
Every returned dataset's platform and URN platform/environment components are validated before output.

Search/lineage use count 1-100 within a local 10,000-result offset window.
Follow both nextStart and nextCount; the latter shrinks for a partial final request near the ceiling.
Inputs reject any start/count pair crossing the window.
pageLimitReached distinguishes a still-incomplete window-limited extraction from ordinary exhaustion.
Keep connection, platform/environment, phrase or lineage seed/direction fixed while paging; offsets are not immutable snapshots and search index/graph updates can shift results.
The upstream docs recommend scroll APIs for large extractions; this package does not claim complete catalog export or invent a scroll cursor.
Search's reported total remains visible, while an absent lineage total treats any nonzero processed page as only a possible continuation.
Offsets advance by the source's confirmed backend page size, not the requested count or number of visible entities.
The released [UrnSearchResultsMapper](https://github.com/datahub-project/datahub/blob/v1.9.1/datahub-graphql-core/src/main/java/com/linkedin/datahub/graphql/types/mappers/UrnSearchResultsMapper.java) maps count from backend pageSize before authorization/lifecycle/unsupported-entity filtering.
Thus a request for 25 with backend count five advances by five, while an empty visible page with backend count 25 still advances by 25.
nextCount preserves the requested size except at the final window boundary.
A zero-progress page that still reports remaining results, visible entities exceeding processed count or an oversized backend page fails explicitly instead of skipping rows or looping.

Schema selects only name, platform/version and fieldPath/type/nativeDataType/nullability.
It excludes raw platform schema, descriptions, editable metadata, tags, owners, samples, profiling data, usage and query text.
maxSchemaFields defaults to 1,000 and cannot exceed 10,000; exceeding it fails rather than truncating the downloaded schema.
fieldOffset/fieldLimit are local slices of one complete bounded schema response, not server-side column paging, so later pages refetch and may observe a schema revision.
A null schema means the dataset is visible but has no supplied schema, distinct from a missing/invisible dataset error.
Field paths/types describe cataloged schema, not a live database query or assurance of data quality/freshness.

Lineage uses the Dataset lineage field with an explicit direction, start/count, separateSiblings true and includeGhostEntities false.
Only one relationship level is selected, and returned degrees must equal one.
Neighbor entities outside DATASET or the fixed platform/environment, plus unresolved/null neighbors, are excluded and counted in excludedScopeCount.
The source's filtered count stays null when absent rather than being fabricated as zero.
The released [direct-lineage resolver](https://github.com/datahub-project/datahub/blob/v1.9.1/datahub-graphql-core/src/main/java/com/linkedin/datahub/graphql/resolvers/load/EntityLineageResultResolver.java) copies the graph page count, and [lineage validation](https://github.com/datahub-project/datahub/blob/v1.9.1/metadata-io/src/main/java/com/linkedin/metadata/entity/validation/ValidationUtils.java) preserves that count while removing invisible/missing entities and recording filtered gaps.
Lineage therefore also advances by its confirmed pre-filter count, without adding filtered again or substituting the visible-neighbor count.
A missing lineage count is insufficient to advance safely and fails explicitly.
A projected page can be empty while additional source relationships remain; it is not a complete graph, cross-platform lineage report or proof of no dependency.
No column lineage, transformation SQL, ownership, actor identity or recursive traversal is selected.
The dataset root is also explicitly reprojected before returning, so original unpaged schema/lineage objects cannot spill into named output.

Each invocation makes one POST, with no automatic retries, page crawl or remote link following and an 8 MiB decoded JSON bound.
GraphQL errors, including HTTP-200 partial responses, fail explicitly rather than treating partial metadata as complete; raw error messages are not returned.
Missing/invisible datasets, wrong scope, invalid pages, HTTP failures and rate limits remain errors rather than empty success.
Metadata labels/URNs can still reveal confidential business structure; review the app audience and treat display strings as untrusted text.
Native access under the saved origin requires independent GraphQL selection, bounds and permission review.

The three shipped query documents were validated against the official repository SDL during development, and fixture requests cover their variables and native POST transport.
Six behavioral tests cover schema projection, scope guards, null/error behavior, immediate lineage exclusions and partial-final-page bounds.
The local provider checks do not establish compatibility with every historical or customized DataHub schema; verify the deployed release before rollout.
No live tenant, access token, private dataset, database query or remote write was used.
