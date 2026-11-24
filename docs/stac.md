# Public STAC imagery metadata

Package `stac`, export `stacProvider`, supports `stac.collection.get`, `stac.items.search`, and `stac.item.get`.
Presets `stac-earth-search` and `stac-planetary-computer` use anonymous public metadata access and never send credentials.
Bind operation options `provider` to `earth-search` or `planetary-computer`, and `collection` to an exact collection ID such as `sentinel-2-l2a`.
Choose the matching preset; these are independent public catalogs, not interchangeable item namespaces.
The package uses [Element 84 Earth Search v1](https://github.com/Element84/earth-search) and [Microsoft's public Planetary Computer STAC service](https://planetarycomputer.microsoft.com/docs/), not Planetary Computer Pro.
Earth Search v2 exists separately; this package deliberately pins the tested v1 API and does not automatically migrate versions.

Search input requires `bbox: [west,south,east,north]` in longitude/latitude degrees, UTC ISO `from` and `to`, and optional `limit` from 1 to 100 (default 25).
Boxes must be ordered and cannot cross the antimeridian; split such searches explicitly.
Time intervals must be ordered and span at most 366 days.
For example use bbox `[-123.2,44.9,-122.7,45.2]`, from `2025-06-01T00:00:00Z`, to `2025-07-01T00:00:00Z`, and limit `1`.
Search intersection and datetime behavior follows the native [STAC search API](https://earth-search.aws.element84.com/v1/api.html); the package does not calculate raster pixels, geographic area coverage, mosaics, or statistics.
Cloud cover is the native item-level `eo:cloud_cover` percentage where present, not cloud coverage measured within the requested box.
Catalog metadata may describe source items spanning a larger area or time interval than the query.

Results retain item ID, collection, optional bounding box, datetime or temporal interval, platform, constellation, optional native ground sample distance, cloud cover, and asset keys/roles/media types/titles.
They omit geometry, arbitrary extension properties, asset hrefs, thumbnails, all other links, signed URLs, and data access tokens.
Collection lookup returns identity, title, description, license, and spatial/temporal extent only.
Item lookup accepts an ID inside the fixed collection and verifies the returned identity.
No asset signing, image download, remote URL fetch, tile rendering, filter expressions, or arbitrary provider endpoint is exposed.

Search returns one page and a nullable `next` continuation URL.
Pass that URL as `cursor` alongside the original bbox, dates, and limit.
Earth Search uses native `next` while Planetary Computer uses `token`; encoded bytes are retained unchanged.
Continuation requires the same exact provider origin, search path, collection, bbox, dates, and limit, with exactly one provider-specific token.
Unknown parameters, changed context, POST continuations, request bodies, duplicate next links, and repeated links fail.
A cursor is public provider authority, not proof of a prior TDAS request or a stable snapshot; results may change while paging.
Do not expose unrelated application state in cursors.

`numberMatched` is optional: Earth Search supplied it during verification, while Planetary Computer did not.
The package does not infer a total from page length or promise deterministic order across catalog updates.
Shared response size is bounded at 8 MiB, pages at the requested limit, and item asset summaries at 1,000 assets.
Oversized or invalid responses fail rather than silently truncate.
Native throttling is surfaced with validated Retry-After where available, without automatic request replay.
Earth Search documents no public service guarantee; neither public preset guarantees capacity or data availability.

Verification used anonymous GETs on both services for collection metadata, a June 2025 Sentinel-2 L2A search, exact item lookup, and the next page through the actual operation handlers.
Both returned distinct first and second item IDs, matching collection/item identities, and projected results without asset hrefs.
Synthetic tests cover safe projections, fixed request context, provider-specific continuation, invalid scope changes, count bounds, and throttling.
No imagery bytes, signed assets, accounts, or credentials were accessed.
NASA CMR has a distinct metadata model and authentication/access rules and is not represented by this STAC package.
