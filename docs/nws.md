# National Weather Service reporting

The `nwsProvider` package reads the fixed public origin `https://api.weather.gov` using the anonymous `nws` template.
Bind each operation with `userAgent`, for example `WeatherReporting (https://your-app.example/contact)` using your actual application contact.
The [NWS API guide](https://www.weather.gov/documentation/services-web-api) requires an identifying User-Agent and currently does not require an API key.
No provider credential, OAuth scope or private authority is claimed; shared ownership fits this public feed.
The guide permits public reuse and describes reasonable undisclosed rate limits and cache-friendly responses.
Coordinate caching and refresh intervals in the Data App; neither named operations nor the native router automatically retry or cache a weather request.

| Operation | GET endpoint | Meaning |
| --- | --- | --- |
| `nws.points.get` | `/points/{lat},{lon}` | Resolve a supported location into WFO/grid identifiers |
| `nws.grid.forecast` | `/gridpoints/{office}/{x},{y}/forecast` or `/forecast/hourly` | Text forecast periods with explicit us/si units |
| `nws.grid.stations` | `/gridpoints/{office}/{x},{y}/stations?limit=…` | Up to 100 nearby observation station identifiers |
| `nws.stations.latest` | `/stations/{id}/observations/latest?require_qc=true` | Latest quality-controlled observation and provider measurement units |
| `nws.alerts.active` | `/alerts/active?point={lat},{lon}` | Current alert messages at one point |

The [published OpenAPI](https://api.weather.gov/openapi.json) is the route/parameter authority.
Points are rounded to four decimals as recommended by the provider; coverage is the NWS service area, not a global forecast service.
A point may have no supported forecast or encounter an upstream outage; those remain errors.
Returned forecast/station/icon/alert URLs are omitted and never followed.
Resolve the numeric grid identifiers, then reconstruct a request on the fixed origin.
Point-to-grid mapping can change, so refresh it periodically rather than persisting it as an immutable identity.

```ts
const point = await service.capability<{properties:{gridId:string;gridX:number;gridY:number}}>(
  "nws", "nws.points.get", {latitude:38.8894,longitude:-77.0352},
);
const {gridId:office,gridX:x,gridY:y} = point.properties;
const forecast = await service.capability("nws", "nws.grid.forecast", {
  office,x,y,units:"us",hourly:false,
});
const stations = await service.capability<{features:{properties:{stationIdentifier:string}}[]}>(
  "nws", "nws.grid.stations", {office,x,y,limit:20},
);
if (stations.features[0]) {
  const latest = await service.capability("nws", "nws.stations.latest", {
    stationId:stations.features[0].properties.stationIdentifier,
  });
  render(forecast, latest);
}
```

Station selection is ordered by provider distance; the closest available station may not be representative of the requested site.
The named station list is one bounded page and does not claim every station or expose a followable cursor.
For additional provider-supported station paging use native routing with explicit limits and same-origin validation.
Text forecasts preserve period start/end, generation/update/valid times, temperature units, precipitation probability and wind text.
The package requests legacy default numeric temperature and string wind fields, without optional forecast quantity-value feature flags.
Observations retain unitCode, qualityControl where supplied, timestamp and null values; missing measurements are not zero.
Latest quality-controlled data can lag real time.
Hourly forecast periods are capped at 200 and alert features at 1,000, with an 8 MiB decoded JSON bound.
Active point alerts are a bounded current collection rather than a historical alert archive or completeness guarantee across locations.
Alert severity, certainty, urgency, effective/onset/expiry/end, message type and provider instructions are retained.
Render alert text as untrusted plain text and retain timestamps; a successful fetch is not evidence that no new alert has since appeared.
This integration does not replace official emergency notification channels.

On 2026-11-24 direct actual-handler public GETs verified point lookup, grid forecast, station discovery, latest KDCA observation and point alerts with manual redirects and a 20-second per-request timeout.
Initial forecast validation caught that the live response has updateTime but no updated field; the contract now treats updated as optional.
Fixture tests cover all five paths, identifying headers, unit/null preservation, URL omission, input constraints, malformed output, rate limits and returned redirects.
No API keys or private data were used, and the checks do not establish continued availability, complete geographic coverage or forecast accuracy.
