# NOAA Climate Data Online reporting

The `noaacdoProvider` package complements NWS forecasts with NOAA NCEI historical climate dataset, datatype, station and observation reads.
Use the static shared `noaa-cdo` template with the exact base `https://www.ncei.noaa.gov/cdo-web/api/v2`.
Obtain a CDO token independently from the [official token page](https://www.ncei.noaa.gov/cdo-web/token), then connect it through the normal sealed static-token flow.
The router sends it only in the documented `token` header.
No email submission, credential lookup or token request is performed by this package.
No OAuth scope or private dataset access is claimed; a shared connection shares the operator's token quota, while a personal definition can hold a viewer-supplied token.
The [official CDO v2 guide](https://www.ncei.noaa.gov/cdo-web/webservices/v2) documents five requests/second and 10,000/day per token.
The package does not coordinate that quota or automatically retry requests.

| Operation | GET path | Purpose |
| --- | --- | --- |
| `noaa-cdo.datasets.list` | `/datasets` | Dataset ID, coverage and available date interval |
| `noaa-cdo.datatypes.list` | `/datatypes` | Supported datatype IDs for selected GHCND/GSOM/GSOY dataset |
| `noaa-cdo.stations.list` | `/stations` | Dataset/location-filtered station IDs, coverage, coordinates and elevation |
| `noaa-cdo.data.query` | `/data` | One station, 1-10 explicit datatypes, explicit dates/units and one page |

Dataset, datatype and station discovery use provider `id` sorting and retain coverage/mindate/maxdate metadata where present.
Station discovery requires a location ID such as FIPS:37 to bound the search.
The named data subset supports Daily Summaries, Global Summary of the Month and Global Summary of the Year.
Use the catalog responses and NOAA data-product documentation to choose matching station and datatype IDs.
A matching dataset interval or datacoverage ratio does not guarantee every station/day/datatype has observations.

```ts
const stations = await service.capability("noaa-cdo", "noaa-cdo.stations.list", {
  datasetId:"GHCND",locationId:"FIPS:37",limit:20,offset:1,
});
const data = await service.capability("noaa-cdo", "noaa-cdo.data.query", {
  datasetId:"GHCND",stationId:"GHCND:USW00094728",
  datatypeIds:["TMAX","PRCP"],startDate:"2025-01-01",endDate:"2025-01-07",
  units:"metric",limit:100,offset:1,
});
render(stations, data);
```

Data requests require units metric or standard, so the provider performs its documented scaling/conversion rather than returning an undocumented raw scale.
Units remain datatype-specific: a number alone is not universally Celsius or millimetres across all data products.
Consult the dataset/datatype definitions for scale, measurement practice and quality flags.
The package preserves date, station, datatype, value and the full attributes flag string; it verifies that returned data match the selected station, datatypes and date window.
Do not treat quality flags, trace precipitation, missing values or station changes as interchangeable with ordinary measured values.
Climate summaries and later quality-control corrections are not real-time forecasts or an immutable publication vintage.

Every response uses the requested explicit one-based offset (default one), limit 1-1,000 and provider resultset metadata.
The guide's examples use resultset.offset=1 for the first record even though some parameter prose calls the default zero; the package always sends one explicitly and verifies the response echo.
Advance nextOffset with the same dataset/location/station/types/dates/units/limit and stop when null.
The next value is computed from returned rows and total count; no URL or cursor is followed.
Metadata can change between requests, and an offset scan is not a snapshot; reconcile observations on station/datatype/date.
The named data window is conservatively less than 366 days for every supported dataset, even where monthly/annual API queries permit longer ranges.
Each response is bounded at 8 MiB decoded JSON and no page is fetched automatically.
A response lacking expected resultset metadata, including an unstructured empty object, is surfaced as provider-invalid-response rather than claimed as confirmed no-data coverage.
Use native routing to inspect unsupported provider response forms or additional documented CDO datasets and filters.

Verification uses fixtures only, including all four paths, sealed token-header placement, repeated datatype parameters, selected units, quality flags, station/time context, offset/count consistency and HTTP errors.
No token was supplied, requested, read or sent, and no authenticated NOAA request was made.
The official documented wire contract is verified; actual token entitlement, data completeness and live response variants remain unverified.
