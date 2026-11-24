# Eurostat public statistics

The `eurostat` template reads Eurostat's European statistical dissemination API without credentials.
Create the definition, set its audience and bind the operations your Data App needs.
The standard dissemination base serves Eurostat statistics.
Comext and Prodcom use a separate Eurostat base.

| Operation | Input | Result |
| --- | --- | --- |
| `eurostat.datasets.search` | Search terms, optional `kind`, `lang`, `limit` and `offset`. | Unique matching table and dataset codes, titles, coverage, source update dates, value counts, total and next offset. |
| `eurostat.datasets.describe` | Dataset code and a selection of dimensions and periods. | Source and update time, dimension order, category codes, translated labels and the selection's total cell count. |
| `eurostat.observations.query` | The same dataset and selection. | One row per selected cell, with dimension codes, numeric or null value, and published status flag. |

Catalogue search downloads the current table of contents and matches all search terms against the title and dataset code in the chosen language.
Search supports English, French and German.
Page offsets apply to that catalogue edition and may shift when Eurostat updates its navigation tree.
Coverage dates and the last data and structure updates use the source's text representation.
[Eurostat catalogue API](https://ec.europa.eu/eurostat/web/user-guides/data-browser/api-data-access/api-getting-started/catalogue-api)

## Read GDP for two countries

```ts
const result = await service.capability("europe", "eurostat.observations.query", {
  dataset: "nama_10_gdp",
  filters: { geo: ["DE", "FR"], na_item: ["B1GQ"], unit: ["CP_MEUR"] },
  time: { kind: "latest", count: 2 },
});
```

Use `datasets.describe` on the same selection to label its dimensions and categories.
Repeated codes within a dimension form a selection, and different dimensions constrain the same request.
A Data App can request explicit `periods`, a `range` with `since` or `until`, or the `latest` periods.
An omitted time selection requests the latest period.
Use either explicit `geo` codes or the provider's `geoLevel` classification.
[Eurostat Statistics API](https://ec.europa.eu/eurostat/en/web/user-guides/data-browser/api-data-access/api-detailed-guidelines/api-statistics)

The row decoder uses the dimension order and category positions supplied by the dataset.
A numeric zero stays zero, an absent observation stays null, and a published flag remains attached to its original cell even when the measurement is missing.
The named query accepts selections of up to 5,000 cells within the 8 MiB response limit.
For a wider series, divide it by geography, time or another dimension.
Eurostat can prepare larger queries asynchronously and asks callers to repeat the same selection later.
TDAS reports `eurostat-query-pending` and leaves the timing of a subsequent request to the app.
[JSON-stat 2.0 dataset format](https://json-stat.org/format/)
