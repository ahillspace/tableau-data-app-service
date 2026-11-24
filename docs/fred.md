# FRED and ALFRED economic series

The `fred` template connects a viewer’s FRED API v1 key using the fixed `https://api.stlouisfed.org/fred` host.
The Federal Reserve Bank of St. Louis requires individual application users to use their own API keys.
Choose the intended audience, keep personal ownership and use the normal owner credential flow.
The service seals the key and places it in the upstream `api_key` query parameter.
The named operations accept economic data selectors and return JSON. [FRED API key requirements](https://fred.stlouisfed.org/docs/api/api_key.html)

| Operation | Purpose |
| --- | --- |
| `fred.series.search`, `fred.series.get` | Find a series and read its title, frequency, units and coverage. |
| `fred.series.observations` | Read a page with observation dates, values and real-time periods. |
| `fred.series.vintage-dates` | Find dates on which an observation changed or the series received new data. |
| `fred.categories.children`, `fred.categories.series` | Browse the subject hierarchy and its series. |
| `fred.releases.list`, `fred.releases.series` | Browse economic releases and the series they contain. |

Attach selected operations at contract major `1` with empty options.
Each page uses the provider's offset and count, except for category children and individual series metadata.
List results preserve FRED's field names, including `seriess` for an array of series.
Use the series units and frequency when presenting observations. [Series search](https://fred.stlouisfed.org/docs/api/fred/series_search.html) [Categories](https://fred.stlouisfed.org/docs/api/fred/category_children.html)

```ts
const result = await service.capability<{
  observations: { date: string; value: string }[];
}>("economic-data", "fred.series.observations", {
  series_id: "GNPCA",
  observation_start: "2015-01-01",
  observation_end: "2020-12-31",
  realtime_start: "2021-05-01",
  realtime_end: "2021-05-01",
  limit: 100,
});
const points = result.observations.map(({ date, value }) => ({
  date, value: value === "." ? null : Number(value),
}));
```

Setting both real-time dates to the same historical date returns the data available as of that vintage.
The observation dates select the periods measured.
The native string representation preserves decimals and the `"."` missing-value marker.
Perform numeric conversion only for the calculations that need it.
Optional unit transformations, frequency aggregation and revisions follow FRED's definitions. [Observations](https://fred.stlouisfed.org/docs/api/fred/series_observations.html) [Vintage dates](https://fred.stlouisfed.org/docs/api/fred/series_vintagedates.html)

The templates, credential placement, date selection and response shapes were verified locally against synthetic inputs and published provider response examples.
An authenticated FRED call requires an individual registered key.
