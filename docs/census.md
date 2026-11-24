# US Census Data API

Connect `census-metadata` to browse public dataset metadata without a provider credential.
Use `census-data` for a viewer's registered Census API key and select the Tableau site audience.
Enter the raw key using the existing personal credential workflow.
The service adds the `key` query parameter at its configured Census destination.
The Census Bureau requires a key for all data queries and permits up to 50 requested variables. [Current query limits](https://www.census.gov/data/developers/guidance/api-user-guide.Query_Limits.html)

| Operation | Result |
| --- | --- |
| `census.datasets.list` | Products for a numeric vintage or the time-series catalog. |
| `census.geographies.list` | Geographic levels, parent requirements, reference dates and supported wildcards. |
| `census.groups.list` | Published statistical table groups for the dataset. |
| `census.groups.get` | Variables and attribute definitions for one table. |
| `census.variables.get` | Definition of one variable, including predicate type and associated attributes when published. |
| `census.observations.query` | Ordered columns and rows for an aggregate geographic selection. |

Attach the selected operations with contract major `1` and empty options.
Dataset paths identify both the vintage and the product, such as `2023/acs/acs5`.
The time-series prefix also works for products that expose the corresponding metadata and query grammar.
Use a dataset's geography and variable definitions to choose a supported query. [Available datasets](https://api.census.gov/data.html) [Query components](https://www.census.gov/data/developers/guidance/api-user-guide/query-components.html)

```ts
const totals = await service.capability("census", "census.observations.query", {
  dataset: "2023/acs/acs5",
  variables: ["NAME", "B01003_001E", "B01003_001M"],
  geography: {
    kind: "hierarchy",
    for: { level: "county", codes: "*" },
    in: [{ level: "state", codes: ["01"] }],
  },
});
```

The API returns selected variables and additional geographic columns.
Use the returned header to identify each column.
Values retain their source strings and nulls, including leading zeros, large integers and special estimate codes.
Consult the dataset's annotation and margin-of-error variables when interpreting suppressed or unavailable estimates.
The named operation preserves an explicit HTTP 204 as `status: "no-data"`.
A normal table, including a header-only result, has `status: "ok"`.
Partition large requests by geography or time to stay within the service's 8 MiB response limit.
An alternative `geography: { kind: "ucgid", ids: [...] }` uses unified geography identifiers for datasets supporting that predicate.
Dataset-specific filters such as `time` are supplied in `predicates`. [Census API user guide](https://www.census.gov/data/developers/guidance/api-user-guide.html)

All five metadata operations were exercised through a locally authenticated service against the public Census HTTPS API.
The credentialed row query was verified with deterministic responses covering headers, annotations, geographic codes, no-data and invalid tables.
