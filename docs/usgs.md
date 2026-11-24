# USGS earthquake data

Use the `usgs` template for the US Geological Survey's public Earthquake Hazards Program.
Choose the Data App's Tableau site audience and attach any of the five read operations with contract major `1` and empty options.
The package uses HTTPS on `earthquake.usgs.gov` and requires no provider credential.

| Operation | Result |
| --- | --- |
| `usgs.catalog.options` | Current supported catalogs, contributors, event types, product types and magnitude types. |
| `usgs.earthquakes.count` | Matching event count and the provider's maximum allowed result size. |
| `usgs.earthquakes.query` | One GeoJSON page for a time interval, with optional geographic, magnitude, depth or revision filters. |
| `usgs.earthquakes.get` | Current event identity, measured properties, revision timestamp and position. |
| `usgs.feeds.recent` | A published past-hour, day, week or month summary at the selected magnitude threshold or significance level. |

Use the summary feeds for current maps and catalog queries for historical selections.
A GeoJSON point stores longitude, latitude and depth in kilometers, in that order.
Event times and update times are milliseconds since the Unix epoch.
Keep null magnitudes, depths where the geometry is absent, and missing intensity observations distinct from zero.
The catalog can revise events after the original report. [GeoJSON summary fields](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php)

```ts
const selection = {
  startTime: "2024-01-01", endTime: "2024-02-01", minMagnitude: 2.5,
  region: { kind: "radius", latitude: 37.77, longitude: -122.42, radiusKm: 150 },
};
const total = await service.capability("seismic", "usgs.earthquakes.count", selection);
const page = await service.capability("seismic", "usgs.earthquakes.query", {
  ...selection, limit: 100, offset: 1, orderBy: "time-asc",
});
```

The catalog offset starts at one and the named page limit is 1,000.
For large or changing selections, partition the time interval, retain event IDs, and reconcile later revisions using the provider's updated timestamp.
A bounding box can cross the antimeridian by using an ordered longitude pair such as 170 and 190.
Use `usgs.earthquakes.get` to read a selected event without transferring its associated product files to the app.
For additional formats and product metadata, native requests can call the same configured service. [Catalog HTTP reference](https://earthquake.usgs.gov/fdsnws/event/1/)

All five named operations were exercised through a locally authenticated service against the public USGS HTTPS APIs.
The automated suite uses deterministic responses and requires no external network access.
