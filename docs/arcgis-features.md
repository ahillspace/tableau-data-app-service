# ArcGIS public Feature Services reporting

`arcgisfeaturesProvider` uses the anonymous shared `arcgis-features` template for public Esri FeatureServer layers.
The included exact demo base is `https://sampleserver6.arcgisonline.com/arcgis/rest/services/Earthquakes_Since1970/FeatureServer/0`.
Replace it with an approved exact public layer before production use, with matching binding options `{layerBase, fields}`.
For the demo, configure `fields: ["objectid", "magnitude"]`.
The native allowlist binds the service to that layer base; no vendor-returned URL is followed.
There are no credentials, OAuth scopes, premium geocoding/routing calls, uploads or edits.
Public accessibility does not establish that every layer's attributes are suitable for an app audience; the operator must select nonsensitive data and fields.
A private layer's token/error envelope fails rather than causing a guessed login flow.
This protocol is distinct from OGC API Features and from the ArcGIS Online search/content APIs.

| Operation | Behavior |
| --- | --- |
| `arcgis-features.layer.get` | Selected field types, object-ID field and query capability metadata |
| `arcgis-features.rows.query` | Attribute-only projection, controlled equality filters and one bounded offset page |
| `arcgis-features.statistics.query` | One ungrouped count/sum/min/max/avg on a configured numeric field |

```ts
const layer = await service.capability("arcgis-features", "arcgis-features.layer.get", {});
const rows = await service.capability("arcgis-features", "arcgis-features.rows.query", {
  equals: {}, offset: 0, limit: 25,
});
const average = await service.capability("arcgis-features", "arcgis-features.statistics.query", {
  equals: {}, field: "magnitude", statistic: "avg",
});
```

The [Esri layer-query reference](https://developers.arcgis.com/rest/services-reference/enterprise/query-feature-service-layer/) defines output fields, offset/count, transfer-limit and statistics behavior.
Row/statistic invocations first fetch the fixed layer's metadata, then make one query only after validating the advertised capabilities and configured fields.
Thus metadata uses one GET and each row/statistic invocation normally uses two GETs, with no automatic retry or background page crawl.
Rows require Query, `supportsPagination`, `supportsOrderBy` and a configured integer object-ID field included in the fixed projection.
Requested limit is 1-1,000 and reduced to the advertised `maxRecordCount`; offset is 0-100,000.
The query sends explicit ascending object-ID ordering and `returnGeometry=false`; a second local projection strips unselected attributes and geometry.
Duplicate/unsafe numeric object IDs and missing selected attributes fail explicitly.
All equalities must use configured identifier-shaped fields, with at most ten comparisons.
String literals are SQL-escaped, numbers remain numeric, and null emits IS NULL.
Numeric equality filters reject integers outside the safe JavaScript integer range before contacting ArcGIS.
Use an exact string value when a field supports a string comparison.
Returned attribute integers outside that range retain their original JSON number text as strings.
Arbitrary SQL, date expressions, spatial joins, geometry, grouped aggregation, token pagination and object-ID bulk fan-out are outside this package.
Date attributes retain the ArcGIS response representation, often epoch milliseconds; inspect field types before interpreting values.

`exceededTransferLimit:false` is the explicit complete signal.
A missing flag returns `completion:"unknown"`, not an invented count-based guarantee.
A true flag with returned rows yields `completion:"more"` and `nextOffset` based on returned rows, subject to the local offset ceiling.
A true flag with no rows, or a reached offset ceiling, returns `completion:"bounded"` and no automatic next offset.
Do not assume a short/empty transfer-limited page is exhausted, or loop indefinitely by repeating an empty page.
Keep binding, equalities, limit and object-ID ordering fixed while requesting the proposed nextOffset, and reconcile IDs across pages.
Concurrent updates can affect a multi-page extraction; there is no snapshot guarantee.
If metadata or transfer behavior cannot support reliable offset extraction, use a separately validated native workflow instead of weakening these checks.

Statistics preflight the advertised support and numeric field type, then request one `tdas_value` scalar without groupBy.
Count follows the provider's count-of-field semantics, including its treatment of nulls; do not relabel it as a count of every row without checking the selected field.
Statistics preserve null/no-observation outcomes and reject transfer-limited aggregate output.
Statistic values remain JSON numbers and are not arbitrary-precision decimal measurements or currency conversions.
Integer statistics outside the safe JavaScript integer range fail with `provider-invalid-response`.
Every response has an 8 MiB decoded JSON bound; HTTP/rate/error envelopes and malformed responses fail explicitly.
Native `service.fetch("arcgis-features", "/query?f=json&where=1%3D1&outFields=objectid%2Cmagnitude&returnGeometry=false&resultRecordCount=25&resultOffset=0")` remains available under the saved layer base, with independent field/capability/paging responsibility.
Named field constraints do not restrict every native request allowed by the public definition.

On 2026-11-24, actual handlers with manual redirects and 20-second request timeouts passed metadata, a one-row projected earthquake query and an ungrouped average magnitude query against Esri's public sample service.
The row returned objectid 1/magnitude 7.8 with a true transfer flag; the aggregate returned 6.081.
Esri demo content and uptime can change and are not a production availability contract.
Fixtures verify preflight/wire projection, SQL escaping, unknown/empty transfer status, unsupported capabilities, malformed/error envelopes, scalar statistics and HTTP 429.
No sensitive personal layer, token, paid service, edit or external write was used.
