# OpenMetadata table catalog

Use the `openmetadata` preset to show a schema's table inventory and top-level column definitions in a Data App.
The package reads table metadata through the [OpenMetadata table resource](https://github.com/open-metadata/OpenMetadata/blob/2.0.9-release/openmetadata-service/src/main/java/org/openmetadata/service/resources/databases/TableResource.java).

## Connect a catalog

Replace the preset's API host with the deployment's exact HTTPS base ending in `/api/v1`.
The preset uses personal ownership, so each viewer supplies their own approved bearer token through the service's sealed credential flow.
For a shared catalog identity, select shared ownership and store a dedicated bot JWT with permission to view the intended tables.
OpenMetadata roles and policies determine what the credential can read.
Private deployments also require network reachability, trusted TLS and the service's private-host setting.
See [OpenMetadata authentication](https://docs.open-metadata.org/latest/api-reference/authentication).

Bind `openmetadata.tables.list` with options like these, substituting values from the intended deployment.

```json
{
  "apiBase": "https://catalog.example.com/api/v1",
  "databaseSchemaId": "11111111-1111-4111-8111-111111111111",
  "databaseSchemaFqn": "warehouse.reporting.public"
}
```

Bind `openmetadata.table.get` with the same options and a `tableId` containing the approved table UUID.
Both operations verify the returned table's parent schema UUID and fully qualified name.
The lookup also verifies the returned table UUID.

## Use the operations

```js
let page = await service.capability("openmetadata", "openmetadata.tables.list", { limit: 25 });
if (page.next) {
  page = await service.capability("openmetadata", "openmetadata.tables.list", {
    limit: 25,
    cursor: page.next,
  });
}
const table = await service.capability("openmetadata", "openmetadata.table.get", {});
```

Listing selects non-deleted tables in the bound schema.
The response includes `data`, the server's current `total` and a nullable `next`.
Pass the returned cursor with the same schema and page size.
Each call fetches one native page with a limit of 1 to 100, defaulting to 25.
The metadata may change between requests. [OpenMetadata paging schema](https://github.com/open-metadata/OpenMetadata/blob/2.0.9-release/openmetadata-spec/src/main/resources/json/schema/type/paging.json)

Both operations request the native `columns` field and return table identity, schema identity and selected top-level column metadata, including types, precision, scale and ordinal positions when supplied.
The column projection omits nested children, sample rows, profiles, owners and source URLs.
Table and column names can reveal business information to the definition's audience.
Responses exceeding 8 MiB or tables with over 1,000 top-level columns produce an error. [OpenMetadata table schema](https://github.com/open-metadata/OpenMetadata/blob/2.0.9-release/openmetadata-spec/src/main/resources/json/schema/entity/data/table.json)

The package reports upstream failures and rate limits through the service's error contract.
Local verification exercised both operations through the viewer API and a TLS test server, including credential placement and metadata projection.
