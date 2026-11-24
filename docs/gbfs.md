# GBFS station reporting

`gbfsProvider` reads fixed public station information/status feeds using the anonymous shared `gbfs` template.
The included exact publisher base is `https://gbfs.lyft.com/gbfs/2.3/bkn/en`, with the two conventional files `/station_information.json` and `/station_status.json`.
The [Citi Bike publisher page](https://citibikenyc-marketing.lyft.net/system-data) identifies GBFS as its public real-time data interface.
Configure matching binding options `{feedBase, version:"2.3", stationIds:[], maxAgeSeconds:300}` and replace the exact saved base with another approved publisher directory when needed.
`stationIds` optionally fixes a subset of up to 1,000 unique IDs; an empty array means the fixed feed's full station set, still returned only in bounded local pages.
No API key, OAuth scope, rider account, booking, trip history or paid service is required by this template.
No individual vehicle identifiers or live free-floating vehicle locations are requested or exposed.
This package intentionally supports station-level availability instead of individual movement tracking.

```ts
const information = await service.capability("gbfs", "gbfs.stations.information", {
  offset: 0, limit: 25,
});
const status = await service.capability("gbfs", "gbfs.stations.status", {
  offset: 0, limit: 25,
});
```

The package explicitly supports the published [GBFS 2.3 reference](https://github.com/MobilityData/gbfs/blob/v2.3/gbfs.md) and [GBFS 3.0 reference](https://github.com/MobilityData/gbfs/blob/v3.0/gbfs.md) through separate input parsers selected by the exact configured `version`.
It validates the selected reporting fields, not every optional extension in a full GBFS conformance suite.
A different feed version is rejected instead of silently interpreted as compatible.
Version 2.3 uses epoch-second timestamps, integer 0/1 station flags and `num_bikes_available`; 3.0 uses ISO timestamps, boolean flags and `num_vehicles_available`.
V3 translated station names remain an array of text/language pairs; a V2.3 name has a null language because the package does not invent a translation tag.
The current evolving specification can contain additional revisions; 1.1, 2.2 and 3.1 are not automatically treated as 2.3 or 3.0.
In particular, the legacy unversioned Citi Bike feed reports 1.1 and is not the 2.3 template endpoint.
Feeds with nonstandard filenames or different directories require an independently configured exact base; discovery links are not fetched or followed automatically.

Station information returns IDs, names, coordinates and optional capacity, excluding rental deep links and unrelated metadata.
Station status returns functional vehicle counts, available/disabled dock counts where supplied, per-type counts where supplied, installed/renting/returning flags and station observation time.
The normalized name `numVehiclesAvailable` retains each version's functional vehicle count; it does not mean that a closed station permits rental.
Always interpret counts together with `isInstalled`, `isRenting` and `isReturning`.
An absent optional dock/disabled/capacity value remains absent, not zero.
Join information and status by station ID, never array position; separate snapshots can differ and do not form an atomic join.
`missingStationIds` exposes requested fixed IDs absent from that particular feed instead of inventing zero inventory.

`lastUpdated` retains the original timestamp representation and `lastUpdatedUtc` provides its normalized UTC value.
Feed `last_updated` represents publisher knowledge, while station `last_reported` represents the station's report to the operator.
`ageSeconds`/`stationAgeSeconds` use the service clock at fetch time and are approximate freshness diagnostics.
`stale` and `stationStale` compare age with the operator's maxAgeSeconds, default 300; the GBFS near-real-time guidance is five minutes.
A freshly published feed can still contain a stale or closed station.
`futureTimestamp` and `stationFutureTimestamp` separately flag timestamps more than 60 seconds ahead of the service clock; investigate clock/data skew instead of assuming freshness.
`ttlSeconds` is publisher refresh guidance, and `refreshDue` indicates that the TTL has elapsed; TTL zero requests immediate refreshability, not automatic polling.
This package does not poll, cache or schedule requests for you.
Respect publisher terms, reuse appropriate cached public data and avoid needless repeated downloads.

Each operation makes one GET and downloads the complete JSON feed, bounded to 8 MiB decoded, before applying the fixed station selection and local `offset`/`limit`.
Limit is 1-1,000 and offset is at most 100,000.
`nextOffset` is local slicing, not an upstream cursor or snapshot guarantee; subsequent calls refetch a potentially changed feed.
Malformed counts/flags/timestamps, duplicate station IDs, wrong versions, invalid JSON and HTTP errors fail explicitly with no automatic retry.
Native `service.fetch("gbfs", "/station_status.json")` uses the same exact publisher directory but requires independent byte limits and field/privacy review.

On 2026-11-24, actual handlers with manual redirects and 20-second request timeouts passed both GBFS 2.3 operations against the versioned Lyft Citi Bike publisher, returning one selected page from 2,519 stations.
The status output showed a fresh feed but an individually stale closed station, confirming the distinction above.
GBFS 3.0 was verified against the official versioned contract and synthetic ISO/boolean/translated-name fixtures, not a live V3 publisher.
Three fixture tests cover both versions, local selection/paging, freshness, malformed flags/counts/version, duplicate IDs and throttling.
No rider data, real-time individual vehicle stream, credential or external write was used.
