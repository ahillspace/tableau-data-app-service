import assert from "node:assert/strict";
import test from "node:test";
import { definitionFromRow } from "../src/connections/definitions.ts";
import { Extensions } from "../src/connections/extensions.ts";
import { builtInProviders } from "../src/extensions/builtins.ts";
import { ckanProvider } from "../src/extensions/ckan/operations.ts";
import { intakeFixture } from "./support/intake.ts";

const uuid = "11111111-1111-4111-8111-111111111111";
const cases: [string, string, Record<string, unknown>][] = [
  [
    "arcgis-features",
    "layerBase",
    { layerBase: "https://catalog.invalid/rest/services/Reports/FeatureServer/0", fields: ["id"] },
  ],
  ["ckan", "catalogOrigin", { catalogOrigin: "https://catalog.invalid" }],
  [
    "collibra",
    "apiBase",
    {
      apiBase: "https://catalog.invalid/rest/2.0",
      communityId: uuid,
      domainId: uuid,
      assetTypeIds: [uuid],
    },
  ],
  [
    "datahub",
    "origin",
    {
      origin: "https://catalog.invalid",
      platformUrn: "urn:li:dataPlatform:snowflake",
      datasetUrns: ["urn:li:dataset:(urn:li:dataPlatform:snowflake,report,PROD)"],
    },
  ],
  ["gbfs", "feedBase", { feedBase: "https://catalog.invalid/feed", version: "2.3" }],
  ["kubernetes", "origin", { origin: "https://cluster.invalid", namespace: "reporting" }],
  [
    "microsoft-dataverse",
    "environmentOrigin",
    { environmentOrigin: "https://example.crm4.dynamics.com" },
  ],
  [
    "ogc-features",
    "apiBase",
    { apiBase: "https://catalog.invalid/api", collectionId: "reports", fields: ["id"] },
  ],
  [
    "openmetadata",
    "apiBase",
    {
      apiBase: "https://catalog.invalid/api/v1",
      databaseSchemaId: uuid,
      databaseSchemaFqn: "reporting.public",
    },
  ],
  [
    "qlik-cloud",
    "tenantOrigin",
    { tenantOrigin: "https://example.us.qlikcloud.com", tenantId: "tenant" },
  ],
  ["salesforce-data360", "apiOrigin", { apiOrigin: "https://example.c360a.salesforce.com" }],
  [
    "salesforce-marketing-cloud",
    "restOrigin",
    { restOrigin: "https://example.rest.marketingcloudapis.com" },
  ],
  ["sap-s4hana", "tenantOrigin", { tenantOrigin: "https://tenant.invalid" }],
  [
    "socrata",
    "catalogOrigin",
    { catalogOrigin: "https://catalog.invalid", datasetId: "abcd-1234" },
  ],
  [
    "woocommerce",
    "apiBase",
    { apiBase: "https://shop.invalid/wp-json/wc/v3", catalogCurrency: "USD" },
  ],
];

for (const [family, field, valid] of cases)
  test(`${family} binding URL validation reports malformed values and retains HTTPS restrictions`, () => {
    const provider = builtInProviders.find((provider) => provider.id === family)!;
    const first = provider.operations[0]!;
    assert.ok(first.options.safeParse(valid).success);
    for (const operation of provider.operations) {
      for (const value of ["catalog.invalid", "https://", ""]) {
        const parsed = operation.options.safeParse({ ...valid, [field]: value });
        assert.equal(parsed.success, false, operation.name);
        if (!parsed.success)
          assert.ok(
            parsed.error.issues.some((issue) => issue.path[0] === field),
            operation.name,
          );
      }
    }
    for (const value of [
      String(valid[field]).replace("https:", "http:"),
      `${valid[field]}?query=1`,
      `${valid[field]}#fragment`,
    ])
      assert.equal(first.options.safeParse({ ...valid, [field]: value }).success, false);
    new Extensions({ providerPackages: [provider] });
  });

test("operator create and PATCH report all invalid binding URLs without changing stored definitions", async (t) => {
  const f = await intakeFixture(false, [ckanProvider]);
  t.after(() => f.close());
  const binding = (catalogOrigin: string) => ({
    enabled: true,
    contractMajor: 1,
    options: { catalogOrigin },
  });
  const input = {
    id: "catalog",
    displayName: "Catalog",
    ownership: "shared",
    authentication: { method: "none" },
    credentialPlacement: { kind: "bearer" },
    apiHosts: ["https://catalog.invalid"],
    audience: [f.siteId],
    scopes: [],
    enabled: true,
    operations: { "ckan.datasets.search": binding("https://catalog.invalid") },
  };
  const created = await f.call("/v1/admin/definitions", { body: input });
  assert.equal(created.status, 201, await created.clone().text());
  const before = await (await f.call("/v1/admin/definitions/catalog")).json();
  const operations = {
    "ckan.datasets.search": binding("catalog.invalid"),
    "ckan.resources.get": binding("https://"),
  };
  for (const [path, method, body] of [
    ["/v1/admin/definitions", "POST", { ...input, id: "rejected", operations }],
    [
      "/v1/admin/definitions/catalog",
      "PATCH",
      { expectedVersion: before.definition.version, operations },
    ],
  ] as const) {
    const response = await f.call(path, { method, body });
    assert.equal(response.status, 400, await response.clone().text());
    const error = (await response.json()).error;
    assert.equal(error.code, "invalid-request");
    for (const name of Object.keys(operations))
      assert.ok(
        error.fields.some(
          (field: { path: string; rule: string }) =>
            field.path === `operations.${name}.options.catalogOrigin` && field.rule.length > 0,
        ),
      );
  }
  assert.deepEqual(await (await f.call("/v1/admin/definitions/catalog")).json(), before);
  assert.equal((await f.call("/v1/admin/definitions/rejected")).status, 404);
  const definition = definitionFromRow(
    await f.db
      .selectFrom("definitions")
      .selectAll()
      .where("id", "=", "catalog")
      .executeTakeFirstOrThrow(),
  );
  assert.ok(
    f.c.definitions.extensions.resolve(
      "ckan.datasets.search",
      input.operations["ckan.datasets.search"],
      definition,
    ).ready,
  );
});
