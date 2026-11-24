# Atlan catalog and immediate-lineage reporting

`atlanProvider` provides controlled index search, glossary-term search and current lineage-list reads on one exact tenant origin.
Replace the `atlan` template's reserved `.invalid` URL with the approved `https://TENANT.atlan.com` origin and configure the matching binding origin.
Binding options are `{origin, assetTypes, connectionQualifiedName?, glossaryQualifiedName?, lineageStartGuids?}`.
Physical asset/lineage operations require a fixed connectionQualifiedName, glossary search requires a fixed glossaryQualifiedName, and lineage additionally requires an explicit approved seed GUID list.
No caller supplies raw Elasticsearch DSL, relationship filters, field paths, arbitrary URLs or an unlimited traversal depth.

The [official API-token documentation](https://docs.atlan.com/get-started/references/api-access) specifies `Authorization: Bearer` and persona-based asset access.
Seal a preissued token separately from Data App source and options, with personas limited to the intended connections/assets and an appropriate expiry.
Tokens can otherwise have administrative/governance API privileges beyond their persona-controlled asset access; a named read-only operation is not a least-privilege transformation of that token.
Use the tenant's actual supported access policy and review native authority before sharing a connection.
This preset has no invented read-only OAuth scope string and does not mint, impersonate or renew a token.
Shared ownership shares the selected token's authority with authorized viewers; use personal ownership if each viewer needs a separate connection.
The native exact-origin allowlist prevents changing tenant destinations through binding options.

| Operation | Result |
| --- | --- |
| `atlan.assets.search` | Active assets within fixed connection/type filters, optionally narrowed by a literal name prefix |
| `atlan.glossary.terms.search` | Active AtlasGlossaryTerm metadata within one exact parent glossary qualified name |
| `atlan.lineage.list` | Approved-seed preflight and one depth-one upstream/downstream page, projected to the configured connection/types |

```ts
const assets = await service.capability("atlan", "atlan.assets.search", {
  namePrefix:"Revenue", offset:0, limit:25,
});
const terms = await service.capability("atlan", "atlan.glossary.terms.search", {
  offset:0, limit:25,
});
const upstream = await service.capability("atlan", "atlan.lineage.list", {
  seedGuid: approvedSeedGuid, direction:"INPUT", offset:0, limit:25,
});
```

The [common search reference](https://docs.atlan.com/product/capabilities/build-apps/sdks/python/search/references/searchable-fields/common) documents exact internal GUID/type/state fields, while the [glossary reference](https://docs.atlan.com/llms/platform/python/glossary/llms.txt) documents `__glossary` and anchor qualified-name metadata.
Search requests use POST `/api/meta/search/indexsearch`, fixed active/type/scope filters, optional literal name prefix, explicit offset/size, GUID sorting and track_total_hits.
Physical asset requests select name and connectionQualifiedName only; glossary requests select name and anchor only.
A second local projection strips owner/creator identities, classifications/meanings, custom metadata, descriptions, SQL, query logs, connection details, samples and unrelated attributes.
The returned identity/status/type/selected labels are still governed metadata and may reveal confidential business structure.
Names are source display data, not safe HTML or instructions.
The response connection or glossary anchor and configured asset types must match the requested scope before search output is returned.

Search and lineage offsets are 0-9,999 and limit is 1-100.
Each native request size is clamped to `min(limit, 10000-offset)`, so even the final partial request stays within the 10,000-record window.
The [pagination reference](https://docs.atlan.com/llms/platform/python/paging/llms.txt) recommends explicit pagination, tracking totals and consistent sorting.
The upstream approximateCount remains named as such; a full raw page always indicates possible continuation even if the approximate count is lower.
A short raw search page continues only when the approximate total exceeds the observed end offset; absent or negative counts provide no extra evidence.
nextOffset advances by the number of raw upstream entities actually returned, never by an unfilled requested page size or by the locally projected count.
This avoids silently skipping unseen offsets on short pages.
pageLimitReached indicates possible additional data beyond the actual 10,000-record ceiling, not merely an empty page.
An empty raw page is valid: no continuation is emitted because there is no observed progress, while hasMorePossible or native lineage hasMore retains any contrary count/provider hint.
These flags do not establish population completeness or a stable snapshot.
Keep binding, prefix, type filters and page size fixed across the proposed offsets.
No search-after token or automatic deep search is invented.
Malformed/ambiguous empty response envelopes fail rather than silently becoming zero results.

The [current lineage guide](https://docs.atlan.com/llms/platform/python/traverse-lineage/llms.txt) documents POST `/api/meta/lineage/list`, distinct from the older getlineage graph call.
A lineage invocation first performs a GUID-exact fixed-connection/type search to verify an approved seed, then requests one page with depth one and INPUT or OUTPUT direction.
Depth zero/unbounded traversal, both-direction fan-out and arbitrary seeds are not exposed.
The response hasMore controls whether a nonempty raw lineage page may continue; offsets advance by all raw entities, including entities removed by local scope projection.
An empty raw page with hasMore true is returned honestly without an advancing offset or a false ceiling claim.
There is no automatic page fetch or recursive graph expansion.
Only same-connection configured-type entities are returned, with excludedScopeCount recording other returned entities omitted by the local boundary.
An empty projected page can therefore still have more upstream pages.
Such a projected list is not a complete graph: crossing-connection/process nodes and their subgraphs can be excluded, and the package does not synthesize edges from list order.
Per-entity depth, when supplied, must not exceed the requested one hop.
The data reflect cataloged lineage, not a guarantee that every current execution/source dependency was ingested or that a missing connection proves no lineage.

Search operations use one POST and lineage uses a seed-search POST plus one lineage POST.
No token/permission mutation, administrative route, credential value or full sensitive attribute is returned.
All responses have an 8 MiB decoded JSON ceiling, with no retries or vendor-link following; HTTP/rate/malformed/scope failures remain explicit.
Native access under the saved tenant retains the token's own broader authority and requires separate action/projection review; named connection/type/seed limits do not change that authority.
The implementation was checked against official raw REST examples and the [official SDK's lineage-list response model/fixtures](https://github.com/atlanhq/atlan-python/blob/main/tests/unit/data/lineage_responses/lineage_list.json).
Seven fixture tests exercise controlled request DSL, glossary anchor identity, current lineage paging/depth/preflight, out-of-scope filtering and malformed/HTTP/input bounds.
No live tenant, token, catalog search, sensitive asset data or external mutation was used.
