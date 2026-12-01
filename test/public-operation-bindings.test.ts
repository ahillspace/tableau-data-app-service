import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Extensions, operationRequiresConnection } from "../src/connections/extensions.ts";
import type { ConnectionDefinition, OperationBinding } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { builtInProviders } from "../src/extensions/builtins.ts";

const families = [
  "arcgis-features",
  "bls",
  "crossref",
  "ecb",
  "gbfs",
  "huggingface-hub",
  "nws",
  "oecd",
  "ogc-features",
  "openfema",
  "sec-edgar",
  "treasury",
  "usaspending",
  "ckan",
  "open-meteo",
  "socrata",
];
const configured: Record<string, OperationBinding["options"]> = {
  "arcgis-features": {
    layerBase:
      "https://sampleserver6.arcgisonline.com/arcgis/rest/services/Earthquakes_Since1970/FeatureServer/0",
    fields: ["objectid"],
  },
  gbfs: { feedBase: "https://gbfs.lyft.com/gbfs/2.3/bkn/en", version: "2.3" },
  nws: { userAgent: "TestApp (fixture@example.invalid)" },
  oecd: { agency: "OECD.SDD.NAD", dataflow: "DSD_NAAG@DF_NAAG_I" },
  "ogc-features": {
    apiBase: "https://demo.pygeoapi.io/stable",
    collectionId: "lakes",
    fields: ["name"],
  },
  "sec-edgar": { applicationName: "TestApp", contactEmail: "fixture@example.invalid" },
  ckan: { catalogOrigin: "https://demo.ckan.org" },
  socrata: { catalogOrigin: "https://soda.demo.socrata.com", datasetId: "4tka-6guv" },
};
const registry = new Extensions({ providerPackages: builtInProviders });
for (const family of families)
  test(`${family} public operations bind through the installed registry`, () => {
    const template = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${family}.json`, import.meta.url), "utf8"),
    );
    const definition = {
      ...definitionTemplateSchema.parse({
        ...template.definition,
        authentication: { method: "none" },
      }),
      id: family,
      version: 1,
      generation: 1,
    } as ConnectionDefinition;
    const operations = builtInProviders
      .find((provider) => provider.id === family)!
      .operations.filter((operation) => operation.requirements?.authentication?.includes("none"));
    assert.ok(operations.length);
    for (const operation of operations) {
      const binding = { contractMajor: 1, enabled: true, options: configured[family] ?? {} };
      const resolved = registry.resolve(operation.name, binding, definition);
      assert.ok(resolved.ready, `${operation.name}: ${resolved.ready ? "" : resolved.reason}`);
      assert.deepEqual(
        registry.validateBindings({ ...definition, operations: { [operation.name]: binding } })
          .errors,
        [],
      );
      assert.equal(operationRequiresConnection(operation, definition), false);
    }
  });
