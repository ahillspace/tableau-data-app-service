# Collibra scoped catalog reporting

`collibraProvider` supplies bounded Core REST API v2 reads for an explicitly configured community, domain and asset types.
Replace the `collibra` template's reserved `.invalid` base with the exact approved tenant API base ending in `/rest/2.0`; an installation context prefix is supported.
Set matching binding `{apiBase, communityId, domainId, assetTypeIds, relationTypeId?}`.
Community scopes the domain list; domain/type IDs independently scope asset operations, and the package does not infer that any configured domain belongs to the configured community.
Use actual IDs from that tenant rather than guessing universal glossary type identifiers.
Built-in Collibra IDs can be UUID-shaped without RFC version/variant bits, so those documented identifiers are accepted without requiring random-v4 formatting.

The [official authentication tutorial](https://developer.collibra.com/tutorials/collibra-rest-api-authentication) documents HTTPS Basic authentication.
This preset seals the approved service-user username/password through the static Basic mechanism; neither belongs in Data App source or options.
Use an approved account with only the required metadata view access, subject to community/domain/asset view permissions and tenant licensing.
There are no invented OAuth scope strings for this Basic preset.
A tenant requiring OAuth or prohibiting Basic needs a separately configured supported connection; the package does not silently switch authentication methods or start a password session.
Shared ownership shares that service user's authority with authorized app viewers; use personal connections when separate credentials are required.
The native exact-base allowlist binds the saved tenant, and named domain/type filters do not rewrite the upstream account's broader permissions.

| Operation | Read projection |
| --- | --- |
| `collibra.domains.list` | One direct-community domain page with type/community references |
| `collibra.assets.search` | One fixed-domain/type page with optional literal name/match-mode filter |
| `collibra.asset.get` | Verified fixed-domain/type asset identity, status and timestamps |
| `collibra.asset-type.get` | One configured type's name, public ID and parent reference |
| `collibra.relations.list` | Existing-asset preflight followed by one configured relation-type edge page |

```ts
const domains = await service.capability("collibra", "collibra.domains.list", {offset:0,limit:25});
const terms = await service.capability("collibra", "collibra.assets.search", {
  name:"Revenue", nameMatchMode:"START", offset:0, limit:25,
});
const edges = await service.capability("collibra", "collibra.relations.list", {
  assetId: approvedAssetId, direction:"outgoing", offset:0, limit:25,
});
```

The [official Core API reference](https://developer.collibra.com/api/references/data-governance) links the current [published OpenAPI contract](https://productresources.collibra.com/docs/downloads/developer/dgc-rest.json).
Search uses documented name filters, exact configured typeIds, typeInheritance false, ID ascending order and no arbitrary query expression.
Configure the tenant's Business Term or other reviewed asset types to use the same operation for glossary discovery.
Assets return names/display names, domain/type/status references and source timestamps, while full attributes, definitions, tags, comments, owners/user identities, samples, quality payloads and connection details are excluded.
Metadata names can still reveal confidential systems or business concepts; authorize and sanitize their presentation accordingly.
createdOn/lastModifiedOn are source epoch-millisecond metadata times, not data-pipeline freshness measurements.

Relations require a configured reviewed relationTypeId and verify the starting asset's existence/domain/type before querying.
This prevents an unknown asset ID from being reported as a genuine asset with no edges.
The output contains relation/type/source/target IDs, excluding neighbor names and attributes.
A neighbor ID can be outside the configured asset domain; the operation does not fetch that neighbor or imply authority to read its attributes.
Relation semantics follow the tenant's model.
These are governance relation edges, not an assertion of complete technical, column or execution lineage.
Full technical-lineage APIs and harvester actions are outside this package; no SQL transformation text or automatic graph traversal is returned.

Page offset is 0-10,000 and limit 1-100, with a single metadata page per request.
Requests send countLimit zero to avoid a full-catalog count solely for display.
`total:-1` means the source count is unavailable; a full page then sets hasMorePossible rather than inventing an exact total.
A reported nonnegative total remains visible and informs pagination, without a snapshot guarantee.
A proposed nextOffset advances by the requested page size under the same binding, filters and limit.
pageLimitReached distinguishes the local offset ceiling or an empty page still reporting more data from ordinary exhaustion.
The upstream API recommends cursors for large/stable extractions; this package deliberately offers a smaller bounded offset workflow, not an unbounded crawler or a fabricated opaque cursor.
Use the tenant's documented native cursor workflow for a separately reviewed large extraction, keeping query scope fixed and validating its completion.

Metadata operations use one GET; relations use an asset GET plus one relation GET.
No automatic retries, link following, exports, mutations or background crawling occur, and each decoded JSON body is bounded to 8 MiB.
HTTP/rate errors, bad page metadata, unknown IDs and scope mismatches fail explicitly.
Native `service.fetch("collibra", "/assets/" + approvedAssetId)` stays under the saved API base but requires its own projection, audience and scope review.
Three fixture tests verify all five operations, Basic template/discovery, native filters, built-in ID formatting, unknown-count pagination, relation preflight and boundary/error handling.
Official references and synthetic responses were used; no live tenant, account/password, export, asset read or external mutation was used.
