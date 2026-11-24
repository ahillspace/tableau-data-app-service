# OGC API Features public reporting

`ogcfeaturesProvider` implements bounded public OGC API Features Core reads, separate from Esri FeatureServer's proprietary query protocol.
The anonymous shared `ogc-features` template pins `https://demo.pygeoapi.io/stable`, the pygeoapi project's public demonstration service.
For the lakes example configure binding options `{apiBase:"https://demo.pygeoapi.io/stable", collectionId:"lakes", fields:["id","name","featureclass"], cursorParameters:["offset"]}`.
Replace the demo with an approved exact public server base for production and configure actual collection/property identifiers.
The native exact origin/base allowlist remains authoritative, and no credentials or OAuth scopes are needed by this preset.
The [OGC Core standard](https://docs.ogc.org/is/17-069r4/17-069r4.html) specifies collections, feature retrieval and next-link paging; Core does not guarantee an SQL filter, property projection or statistics endpoint.
Accordingly, this package uses Core bbox/datetime filters, local fixed property projection and no invented statistics or CQL support.

| Operation | Result |
| --- | --- |
| `ogc-features.collections.list` | One discovery document, selected collection IDs/titles/descriptions/CRS and an explicit partial-discovery signal |
| `ogc-features.collection.get` | Selected metadata for the fixed collection, with identity validation |
| `ogc-features.items.query` | One GeoJSON page, selected properties/feature IDs and a validated next cursor |

```ts
const collections = await service.capability("ogc-features", "ogc-features.collections.list", {});
const collection = await service.capability("ogc-features", "ogc-features.collection.get", {});
const first = await service.capability<{
  features: {id?:string|number; properties:Record<string,unknown>}[];
  nextCursor:string|null; hasMore:boolean;
}>("ogc-features", "ogc-features.items.query", {limit: 25});
if (first.nextCursor) {
  const second = await service.capability("ogc-features", "ogc-features.items.query", {
    limit: 25, cursor: first.nextCursor,
  });
}
```

Feature pages request `Accept: application/geo+json`, limit 1-1,000 and at most one optional instant datetime filter.
`bbox` accepts `[west,south,east,north]` in Core's default CRS84 longitude/latitude order, bounded to the globe and without antimeridian crossing.
For example `{limit:25, bbox:[-10,20,10,40], datetime:"2025-01-01T00:00:00Z"}` selects the server's matching features, not a geometry clipped to that rectangle.
Temporal meaning follows the collection's primary temporal property and advertised data; a server lacking temporal data cannot be assumed to implement a meaningful temporal filter.
Intervals, alternate CRS, CQL/filter languages, sort expressions, feature writes, tiles and geometry processing are outside these operations.
Collection metadata preserves advertised CRS names without fetching their URLs.
For a feature collection with no applicable temporal property, omit datetime.

The configured property projection is local because Core does not define a universal properties parameter.
The upstream GeoJSON can contain geometry and other properties, while named output contains only feature ID and the configured properties in their original JSON types.
Null properties remain null; a missing configured property fails instead of being fabricated as null.
Only property names suitable for the intended audience should be configured, and unselected geometry/links are omitted.
JSON numbers retain normal JavaScript numeric precision; use source string identifiers when exact large integer identity is required.

OGC next links can use implementation-specific opaque pagination rather than numeric pages.
The operation never guesses an offset and never follows a next URL automatically.
It validates the same HTTPS origin, saved base path, collection/items resource and unchanged limit/bbox/datetime values before returning `nextCursor`.
Only configured pagination parameter names can vary: supported names are `offset`, `startIndex`, `cursor` and `token`.
For pygeoapi, use `offset`; a server needing another transport or parameter contract requires a separately reviewed integration.
Unknown query parameters, changed filters/limits, duplicate parameters, fragments, userinfo, changed collections/hosts and repeated immediate cursors fail explicitly.
Do not loosen this validation just because a server returns an arbitrary link.
Keep all original filters and limit fixed while submitting the returned cursor under the same binding.
The connection's upstream public authority is the access boundary; this cursor is a validated resource continuation, not a cryptographic private-session token.

`hasMore` reflects a validated usable next link, not a row-count heuristic.
`numberReturned` is validated against actual rows and `numberMatched` remains optional or `"unknown"` as supplied.
Collections discovery itself can be paged; `hasMoreCollections:true` signals that the one returned discovery document is incomplete, and this package does not follow its links.
Feature next links with no usable JSON representation, malformed counts/schema and missing selected properties fail instead of claiming complete extraction.
There is no snapshot guarantee when a collection changes between requests.
Each invocation makes one GET, no automatic retry, with an 8 MiB decoded JSON ceiling.
Native `service.fetch("ogc-features", "/collections/lakes/items?limit=25")` uses the saved server base, but the caller must independently constrain response size/projection and inspect every continuation boundary.

On 2026-11-24, actual handlers with manual redirects and 20-second request timeouts passed collections discovery, lakes metadata and a limit-one GeoJSON query against the public pygeoapi demo.
The projected row was Lake Baikal, with numberMatched 25 and validated next cursor `/collections/lakes/items?offset=1&limit=1`.
Demo data and uptime may change; this is public runtime evidence, not a private deployment or conformance certification.
Fixtures verify discovery partialness, null/projected values, core filters, safe paging and rejection of cross-origin/resource/filter/duplicate-parameter continuations, bad counts and HTTP 429.
No credentials, paid call, sensitive personal feature data or external write was used.
