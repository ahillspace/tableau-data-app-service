# Open-Meteo environmental reporting

The `openmeteoProvider` package offers single-location hourly forecasts, historical reanalysis and location search.
The `open-meteo` template is anonymous and uses the three exact public forecast/archive/geocoding origins.
Its binding option is `access:"free-noncommercial"`.
The separate `open-meteo-customer` template seals a customer key and places it in the documented `apikey` query parameter on the three exact customer origins.
Its binding option must be `access:"customer"`.
No secret belongs in binding options or capability input, and the native router's exact allowlist prevents a binding from reaching a different origin.
Shared ownership is appropriate to a public feed or an operator's licensed subscription; neither template grants OAuth scopes.

The [terms](https://open-meteo.com/en/terms) restrict free API hosting to noncommercial use and require attribution under CC BY 4.0.
An internal business Data App does not automatically qualify as noncommercial.
The [pricing page](https://open-meteo.com/en/pricing) lists free hosting limits and customer plan entitlements; archive access currently requires the applicable Professional/Enterprise entitlement rather than Standard.
A paid subscription grants commercial hosting access, while data attribution still applies.
Check current entitlement and credit Open-Meteo and applicable underlying data sources in the Data App.
No purchase, subscription or licensed customer request was made during verification.

| Operation | GET path | Bound |
| --- | --- | --- |
| `open-meteo.forecast.hourly` | `/v1/forecast` | One point, 1-7 days, 1-5 selected variables |
| `open-meteo.archive.hourly` | `/v1/archive` | One point, explicit inclusive date window of at most 31 days |
| `open-meteo.locations.search` | `/v1/search` | Name search, optional ISO country code, at most 20 matches |

Use the [forecast](https://open-meteo.com/en/docs), [archive](https://open-meteo.com/en/docs/historical-weather-api) and [geocoding](https://open-meteo.com/en/docs/geocoding-api) references for provider definitions and model/source details.
Selected weather variables are temperature_2m, relative_humidity_2m, precipitation, wind_speed_10m and weather_code.
Choose Celsius/Fahrenheit, kmh/ms/mph/kn and mm/inch explicitly when needed; defaults are Celsius, kmh and mm.
Returned provider units are retained rather than inferred from display labels.
All hourly requests use GMT/UTC with ISO timestamps, avoiding local DST day-length ambiguity.
Response coordinates/elevation describe the selected model cell and can differ from the requested location.
Hourly array lengths are checked against the time axis and requested window; missing values remain null.
Archive output is model-based reanalysis with source-dependent availability and delay, not a station observation or a stored forecast vintage.
Forecast models and values can change between requests; no model run or snapshot consistency is promised.
Weather codes are provider/WMO codes, not temperatures.

```ts
const places = await service.capability<{results:{name:string;latitude:number;longitude:number}[]}>(
  "open-meteo", "open-meteo.locations.search", {name:"New York",countryCode:"US",count:5},
);
if (places.results[0]) {
  const {latitude,longitude} = places.results[0];
  const forecast = await service.capability("open-meteo", "open-meteo.forecast.hourly", {
    latitude, longitude, hourly:["temperature_2m","precipitation"],
    forecastDays:3, temperatureUnit:"celsius", precipitationUnit:"mm", windSpeedUnit:"kmh",
  });
  render(forecast);
}
```

There is no cursor or automatic pagination.
For historical reporting partition dates into explicit disjoint windows, accounting for inclusive start/end dates.
Each invocation makes one GET and performs no retry; JSON decoding is bounded at 8 MiB.
Malformed units, mismatched arrays, HTTP errors and rate limits are surfaced rather than converted into empty weather.

On 2026-11-24 all three free operations were run directly through their actual handlers against public APIs with a 20-second per-request timeout and manual redirects.
Forecast, two-day archive and geocoding responses passed the output contracts.
Fixture tests additionally cover customer host selection without a real key, query encoding, units/nulls, empty geocoding, window limits, malformed arrays and HTTP 429.
These checks do not establish customer entitlement, uptime, every model or weather accuracy.
