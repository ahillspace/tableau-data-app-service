# EIA v2 energy reporting

The `eiaProvider` package reads U.S. Energy Information Administration v2 route metadata, facet values and bounded data pages on `https://api.eia.gov`.
Use the static shared `eia` template, seal an operator-owned registered API key and bind a fixed `route`, such as `electricity/retail-sales`.
The router places the key only in the documented `api_key` query parameter; no key belongs in options, source code or operation inputs.
No OAuth scopes or private data permissions are claimed.
The [official registration page](https://www.eia.gov/opendata/register.php) requires a key for API use and explains attribution and usage terms.
No key was registered or obtained for this implementation, and no keyed live request was made.

| Operation | GET path under `/v2/{route}/` | Purpose |
| --- | --- | --- |
| `eia.routes.metadata` | empty suffix | Dataset descriptions, child route IDs, frequencies, available data columns/units and facets |
| `eia.facets.list` | `facet/{facet}/` | Available IDs/names/aliases and totalFacets |
| `eia.data.query` | `data/` | Explicit data columns/frequency/date bounds/facets/sorts and one offset page |

The [current EIA technical reference](https://www.eia.gov/opendata/documentation.php) describes route discovery, JSON values, filters, sort and pagination.
The API family is v2; current patch notes identify service version 2.1.12, not a different `/v2.1.12` endpoint.
Select a route in the [official API browser](https://www.eia.gov/opendata/browser/) and bind it explicitly.
Child route names are metadata, not URLs that the package follows automatically.
The package accepts only validated route segments under the fixed origin, excludes request/key echoes and never follows pagination links.
For a child dataset create another binding with that exact route; native routing remains available for additional official v2 features.

```ts
const metadata = await service.capability("eia", "eia.routes.metadata", {});
const sectors = await service.capability("eia", "eia.facets.list", {facet:"sectorid"});
const page = await service.capability("eia", "eia.data.query", {
  frequency:"monthly", data:["price"],
  facets:{stateid:["CO"],sectorid:["RES"]},
  start:"2025-01", end:"2025-12", offset:0, length:12,
  sort:[
    {column:"period",direction:"asc"},
    {column:"stateid",direction:"asc"},
    {column:"sectorid",direction:"asc"},
  ],
});
render(metadata, sectors, page);
```

This example's columns, facets and frequency belong to electricity retail sales; other routes expose different contracts in metadata.
Use metadata's frequency and period format, with matching start/end precision rather than mixing a month with a full date.
The API has route-specific period semantics and recent date-bound fixes; validate an expected boundary record when building a report.
This package supports common annual/quarterly/monthly/weekly/daily/hourly frequencies and conservative period syntax; use native routing for other route-specific formats.
Each data page requires explicit sort columns; include all relevant facet identifiers after period to resolve ties during offset paging.
Keep route, frequency, data columns, facets, dates and sort unchanged; advance offset by rows returned until a short/empty page or the reported total is reached.
Totals are retained as provider strings/numbers rather than silently rounded.
A mutable offset scan is not a snapshot and can shift when records are revised.

EIA caps JSON data at 5,000 rows per response; the named package caps length at 1,000 and offset at 1,000,000.
Facet lookup is one bounded response capped at 5,000 values; compare totalFacets with returned length and use native documented discovery if more are needed.
The package does not claim an invented facet cursor or automatically walk routes/pages.
All decoded JSON is bounded at 8 MiB and each invocation makes one GET without retries.
Data values remain strings where supplied, preserving leading zeroes and precision; units and any provisional/status columns supplied in rows remain intact.
Use route notes and source publications to interpret preliminary/revised values; no stable publication vintage is promised.
Top-level and response warning/description fields are retained alongside confirmed data, so HTTP 200 is not treated as proof of complete, warning-free output.
Missing response objects, wrong frequency, oversized rows and HTTP errors remain errors.

EIA documents per-second/per-hour key throttling and temporary suspensions rather than a universal fixed quota in the technical reference.
Respect current account limits, retain reusable public data appropriately and do not interpret the JSON row cap as a request-rate allowance.
Credit EIA without implying endorsement and preserve methodological context.
Six combined BLS/EIA fixture tests cover metadata/facet/data paths, query arrays and sorts, sealed-placement template, string values/units, warning retention, request-echo omission, invalid routes, failures and rate limits.
EIA wire/output behavior is source-checked and synthetic-tested, not authenticated live-service evidence.
