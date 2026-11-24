# Bureau of Labor Statistics time series

The `blsProvider` package reads public BLS v1 data on the exact origin `https://api.bls.gov`.
Use the anonymous shared `bls` template and the `bls.series.query` binding with empty options.
No registration, sealed key or OAuth scope is needed for this v1 operation.
The [official v1 signatures](https://www.bls.gov/developers/api_signature.htm) define the JSON POST `/publicAPI/v1/timeseries/data/` contract.
Each request provides 1-25 unique, case-sensitive series IDs and an inclusive explicit startYear/endYear window of at most ten years.
Single-series GET returns the past three years and is deliberately not used for bounded year queries.

```ts
const data = await service.capability<{
  status:string; message:string[]; incomplete:boolean; unresolvedSeriesIds:string[];
  Results:{series:{
    seriesID:string;
    data:{year:string;period:string;periodName:string;value:string;footnotes:{code?:string;text?:string}[]}[];
  }[]};
}>("bls", "bls.series.query", {
  seriesIds:["LNS14000000"], startYear:2025, endYear:2025,
});
render(data.Results.series, data.message, data.incomplete);
```

`LNS14000000` is an example series identifier; select the actual survey, population, geography, units and seasonal-adjustment series needed using the [BLS series tools](https://www.bls.gov/data/).
Version 1 does not supply series catalog descriptions, so do not infer a full unit/adjustment definition from a numeric value alone.
Values remain strings, including survey missing/suppressed symbols, and periods remain provider codes with periodName.
Do not treat M13 (annual average), quarterly/semiannual periods or every period code as a calendar month.
Footnotes, including preliminary/revision indicators, are retained; later releases may revise history.
This API supplies current published data, not a guaranteed real-time vintage history.

The BLS HTTP status alone is insufficient: the operation requires `REQUEST_SUCCEEDED`, validates returned series identities and retains all message strings.
A successful status may still include a warning or invalid/empty series.
`unresolvedSeriesIds` lists requested series absent from the response or returned without observations.
`incomplete:true` marks any such series or provider message; it is a conservative signal to inspect, not a claim that all other requests are complete.
Confirmed observations are retained with that signal rather than discarded.
An empty series can mean unavailable observations in the selected interval, not necessarily an invalid ID.
There is no cursor; split larger workloads into explicit nonoverlapping year windows/series batches and reconcile by seriesID/year/period.
One invocation makes one POST, with no automatic retry and an 8 MiB decoded JSON bound.

The [BLS FAQ](https://www.bls.gov/developers/api_faqs.htm) currently documents v1 limits of 25 queries/day, 25 series/query, ten years/query and 50 requests per ten seconds.
Shared service egress can share a quota; cache approved public results and schedule deliberately.
Registered v2 offers larger bounds and metadata/calculations, but requires annual registration renewal and a registrationkey in the documented JSON/form body.
The current credential-placement engine does not inject sealed credential fields into arbitrary business request bodies.
This package therefore does not provide a misleading v2 preset or ask builders to place a registration key in input/options.
Use a separately supported integration if registered v2 access is required; do not expose that key through Data App source.

On 2026-11-24 an anonymous real POST through the actual operation handler returned `REQUEST_SUCCEEDED`, no messages and twelve 2025 observations for LNS14000000, passing output validation with a 20-second timeout and manual redirects.
An exploratory single-series GET also confirmed that query-string years do not constrain its three-year signature.
Fixtures verify JSON/year encoding, preliminary notes, partial messages, unresolved series, limits, malformed identities, status failures and HTTP 429.
No registered key, private data or BLS write endpoint was used.
