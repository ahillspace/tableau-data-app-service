# OECD Data Explorer reporting

The `oecdProvider` package uses the current OECD Data Explorer SDMX REST service at the exact base `https://sdmx.oecd.org/public/rest`.
Use the anonymous shared `oecd` template with binding options `agency`, `dataflow` and optional `version` (default `latest`).
No account key, OAuth scope or private access is claimed.
The [official OECD API guide](https://www.oecd.org/en/data/insights/data-explainers/2024/09/api.html) documents the Data Explorer query builder, positional dimensions and JSON/CSV formats.
The [live service index and swagger](https://sdmx.oecd.org/public) distinguish this public SDMX REST endpoint from legacy OECD.Stat and separate dissemination spaces.
This package supports the main `public` space only; CRS/TiVA dedicated spaces require separate definitions and their own query restrictions.

| Operation | GET path | Output |
| --- | --- | --- |
| `oecd.dataflows.get` | `/dataflow/{agency}/{flow}/{version}` | Identity/version, description, structure URN and provider annotations |
| `oecd.data.query` | `/data/{agency},{flow}[,{version}]/{key}` | Decoded observations and dimension/attribute value dictionaries |

Generate your initial selection with the Data Explorer's Developer API tool and obtain dimension order from its structure query.
The package's flow metadata request uses `format=json-structure-2.0.0&references=none`; it does not enumerate all structures/codelists or follow their links.
Use the native structure query for full dimension/codelist discovery.
Data requests use the documented `format=jsondata&dimensionAtObservation=AllDimensions`, with explicit startPeriod/endPeriod.
No caller-controlled URL, raw query string, wildcard or empty dimension is accepted.
Each dimension permits 1-10 selected codes, the full key at most 100 combinations, and the period interval at most five calendar years.
The named period subset is annual, monthly or quarterly with matching start/end precision.
Codes and positions are dataset-specific; selecting a syntactically valid code does not establish that data exist for that slice.

```ts
// Bind these operations to agency OECD.SDD.NAD, dataflow DSD_NAAG@DF_NAAG_I,
// version latest. Inspect metadata annotations before using this example in reporting.
const flow = await service.capability("oecd", "oecd.dataflows.get", {});
const data = await service.capability("oecd", "oecd.data.query", {
  dimensions:[["A"],["BRA"],["B1GQ_R_GR"],["PC"],["NAAG_I"]],
  startPeriod:"2023",endPeriod:"2023",
});
render(flow, data);
```

This verified example selects annual Brazil real GDP growth, percent, NAAG chapter I.
The provider marks this example flow with a `NonProductionDataflow` annotation, which the metadata operation retains.
It is useful for demonstrating the wire contract, not a recommendation to use a nonproduction dataset as an authoritative production report.
Choose the current production dataset and its definitions in Data Explorer for the intended analysis.
`latest` is not an immutable schema version; the resolved version is visible in metadata.
Explicit version requests are supported as input but returned HTTP 500 for this example during verification, so no automatic fallback or version-pinning success is claimed.

The decoder requires a single flat SDMX-JSON dataset and rejects unsupported series/dataset attribute layouts rather than dropping them.
Dictionary indexes are checked and expanded into dimension codes and attribute codes, preserving nulls and observation values as supplied.
The returned dictionaries also retain human labels for code interpretation.
Keep UNIT_MEASURE, UNIT_MULT, OBS_STATUS and other provider attributes with values; do not silently apply or discard a multiplier, preliminary flag, adjustment or missing-value status.
There is no invented page cursor: SDMX first/last observation options operate per series, not as a universal row page.
Named output is capped at 1,000 observations and decoded JSON at 8 MiB; narrow dimension selections or partition explicit time windows when a request exceeds those bounds.
A partitioned scan is not a snapshot or publication-vintage archive and observations can be revised.
Provider no-record text, unsupported JSON, malformed indexes, HTTP errors and throttling remain errors rather than fabricated empty datasets.
One invocation makes one GET and never retries or follows redirects.
For native CSV use the official format=csvfile or csvfilewithlabels query option and the streaming `service.fetch` API, maintaining the same fixed host and bounded selection.

The [OECD best-practices guide](https://www.oecd.org/en/data/insights/data-explainers/2024/11/Api-best-practices-and-recommendations.html) currently limits data downloads to 60 per hour and warns that VPN/anonymised or automated traffic can be challenged.
Do not bypass those controls; preserve cached public extracts and attribution under OECD terms.
On 2026-11-24 real anonymous GETs through both actual operation handlers passed validation with a 20-second timeout and manual redirects.
The example query returned one observation; the metadata resolved version 1.0.
A format=jsondata request succeeded without a versioned SDMX Accept header, while the same tested header form returned HTTP 500; the package therefore uses the official format parameter without that header.
Fixtures verify query keys, decoded indexes/labels/nulls, annotations, URL omission, bounds and HTTP/malformed failures.
These checks establish the verified public request shape, not every dataflow, version, country or uninterrupted availability.
