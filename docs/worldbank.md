# World Bank Indicators

The `worldbank` template connects a Data App to the public World Bank Indicators API v2.
Use it to compare economic and development measures, retrieve source notes and look up country and aggregate classifications.
Choose the Tableau site audience and attach the desired operations with contract major `1` and empty options.
This connection uses the `none` authentication method. [Indicators API overview](https://datahelpdesk.worldbank.org/knowledgebase/articles/889392-about-the-indicators-api-documentation)

| Operation | Data |
| --- | --- |
| `worldbank.countries.list`, `worldbank.countries.get` | Names, country or aggregate codes, regions and income groups. |
| `worldbank.sources.list` | Dataset IDs, labels and published metadata. |
| `worldbank.topics.list`, `worldbank.regions.list`, `worldbank.income-levels.list` | Classification codes and labels for selectors. |
| `worldbank.indicators.list`, `worldbank.indicators.get` | Indicator names, units, source notes and dataset membership. |
| `worldbank.observations.list` | Reported values with the indicator, country, date and unit for each observation. |

```ts
const page = await service.capability("development-data", "worldbank.observations.list", {
  countries: ["CAN", "USA"],
  indicators: ["SP.POP.TOTL", "NY.GDP.MKTP.CD"],
  source: 2,
  date: "2015:2025",
  page: 1,
  perPage: 100,
});
```

Every operation returns `{ pagination, rows }`.
Read `pagination.page`, `pages`, `perPage` and `total` as numbers.
Advance one page at a time, preserving the selection.
Observation pages also retain the source ID and update date when the API supplies them.
Null observations mean that a value is unavailable.
Country lists include aggregate economies, so use country metadata when computing regional totals. [Country queries](https://datahelpdesk.worldbank.org/knowledgebase/articles/898590-country-api-queries)

Choose a source when requesting multiple indicators or when an indicator code belongs to more than one dataset.
For annual, quarterly and monthly series, use the provider's period notation, such as `2020:2024`, `2023Q1:2023Q4` or `2024M01:2024M12`.
Use one of `mostRecent` and `mostRecentNonempty` to ask about recency.
The API can return an error envelope with HTTP 200, which a named operation reports as `worldbank-api-error`.
The package retrieves one bounded page per invocation. [Query parameters](https://datahelpdesk.worldbank.org/knowledgebase/articles/898581-api-basic-call-structures) [Indicator metadata](https://datahelpdesk.worldbank.org/knowledgebase/articles/898599-indicator-api-queries)

All nine named operations were exercised through an authenticated local TDAS HTTP route against the public provider.
Deterministic tests cover null observations, mixed numeric/string pagination metadata and invalid upstream responses.
