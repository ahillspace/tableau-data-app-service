# OpenAQ v3 air-quality reporting

`openaqProvider` supplies read-only air-quality reporting on the exact `https://api.openaq.org/v3` base with the shared `openaq` template.
The [official authentication documentation](https://docs.openaq.org/using-the-api/api-key) requires an operator's API key in `X-API-Key`.
Import that key through the service's sealed static credential interface; never place it in Data App source, options, inputs or query parameters.
There is no OAuth scope or automatic key-renewal flow in this preset.
Shared ownership shares the selected account's quota/authority with authorized viewers; use separate personal connections when that is required.
Binding options fix one positive `locationId` and 1-50 unique `sensorIds` selected from that location.
No location search, arbitrary sensor selection, private monitor access or automatic expansion across the globe occurs.
The public [OpenAPI document](https://api.openaq.org/openapi.json) is the wire-contract source for response fields and paths.

| Operation | Behavior |
| --- | --- |
| `openaq.location.get` | Fixed location metadata, provider/owner, timezone, parameter-bearing sensors, data dates and license attribution |
| `openaq.sensors.list` | Configured sensor metadata from the fixed location, plus missing configured IDs |
| `openaq.measurements.query` | Preflight sensor membership/units, then one raw measurement page in an explicit interval at most 31 days |

```ts
const location = await service.capability("openaq", "openaq.location.get", {});
const sensors = await service.capability("openaq", "openaq.sensors.list", {});
const observations = await service.capability("openaq", "openaq.measurements.query", {
  sensorId: 3917,
  datetimeFrom: "2025-01-01T00:00:00Z", datetimeTo: "2025-01-02T00:00:00Z",
  page: 1, limit: 100,
});
```

The sensor ID above is illustrative: configure an actual approved location and one of its actual sensors before using a key.
Location and sensor reads use one GET; each measurement invocation first requests the fixed location's sensors and then makes one measurement GET if the configured sensor is present.
This validates actual location membership and checks each returned measurement's parameter ID and units against sensor metadata.
It does not make an inference about pollutant identity from the numeric value or sensor name alone.
No coordinates are included in named location/measurement output, while public descriptive location/provider names and attribution remain available for reporting provenance.
License/attribution URLs are data only and are never automatically followed.

The [measurement resource documentation](https://docs.openaq.org/resources/measurements) distinguishes original measurements from precomputed hourly/daily data and on-demand aggregations.
This package deliberately uses `/sensors/{id}/measurements` only; it does not label those raw observations as daily means or AQI.
Every result retains the parameter name/units, value including null or negative values, `flagInfo.hasFlags`, period label/interval, UTC/local timestamps and coverage information where supplied.
Do not remove a flag, convert negative readings to zero, assume missing data are zero, or combine mass concentration and gas-ratio units without an explicit scientific conversion policy.
A flagged reading requires interpretation against the source's quality policy; `hasFlags` alone does not provide every detailed flag reason.
Coverage percentages and expected/observed counts support completeness assessment but are not independent accuracy certification.
JSON values remain normal JavaScript numbers with corresponding precision limits.

Both datetime inputs require explicit timezone offsets, preventing accidental server-local date interpretation.
The returned `period` describes the measurement's actual time support; preserve UTC/local values and interval when comparing observations.
`queriedAt` is the service fetch time, while `lastObservationUtc` is the greatest returned period-end UTC timestamp, or null if no usable period end was returned.
It is the latest observation on this returned page, not a claim about the sensor's global latest data.
Historical intervals are deliberately not classified as stale simply because they precede the current date.
Inspect location/sensor `datetimeLast` and the requested interval to distinguish collection latency, inactive monitors and intentionally historical queries.
The provider does not invent a live-data health status or an air-quality health recommendation.

The [pagination guide](https://docs.openaq.org/using-the-api/pagination) documents page/limit and `meta.found`.
Limit is 1-1,000 and page is 1-1,000; metadata must match the requested page and limit.
A numeric found value yields `paginationCertainty:"reported-total"`.
A string/null/absent found value remains unmodified, and a full page yields only `paginationCertainty:"page-size"` with `hasMorePossible:true`; the proposed next page can be empty.
Keep sensor, interval, limit and connection fixed while changing page, and reconcile by parameter/period because pages are not immutable snapshots.
`pageLimitReached:true` distinguishes the local 1,000-page bound from exhaustion.
No provider-returned URL is followed, and no automatic page crawl or retry occurs.

The [published general-use limits](https://docs.openaq.org/using-the-api/rate-limits) are 60 requests/minute and 2,000/hour per API key, with custom higher-limit agreements separate.
Measurement preflight counts toward that quota, so plan two requests per normal measurement invocation and stop unneeded polling.
Observe the source attribution requirements and monitor API policy changes before production use.
HTTP errors/429, wrong membership/parameter/units/page, malformed JSON and responses over the 8 MiB decoded ceiling fail explicitly.
Native `service.fetch("openaq", "/locations/1")` uses the sealed key on the saved base, with independent field, location, paging and quota responsibility.
Named location/sensor restrictions do not change the upstream account's broader native authority.

Only official public documentation/OpenAPI and synthetic responses were accessed for this integration.
No real API key, keyed measurement request, private account, purchase or write was used.
Three fixture tests verify the header-placement template, fixed identities, membership preflight, date encoding, units/negative values/flags/periods, uncertain pagination and HTTP/mismatch/boundary failures.
