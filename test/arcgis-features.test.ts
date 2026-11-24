import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { arcgisfeaturesProvider as provider } from "../src/extensions/arcgis-features/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  layerBase: "https://geo.example.invalid/arcgis/rest/services/Test/FeatureServer/0",
  fields: ["objectid", "magnitude", "name"],
};
const metadata = {
  id: 0,
  name: "Test",
  type: "Feature Layer",
  objectIdField: "objectid",
  maxRecordCount: 100,
  capabilities: "Query",
  supportsStatistics: true,
  advancedQueryCapabilities: { supportsPagination: true, supportsOrderBy: true },
  fields: [
    { name: "objectid", type: "esriFieldTypeOID" },
    { name: "magnitude", type: "esriFieldTypeDouble" },
    { name: "name", type: "esriFieldTypeString" },
  ],
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("ArcGIS public template/discovery and metadata-first fixed projection/escaped equality", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/arcgis-features.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const p = await call(
    1,
    [
      metadata,
      {
        features: [
          { attributes: { objectid: 1, magnitude: 7.8, name: "O'Brien", secret: "omit" } },
        ],
        exceededTransferLimit: true,
      },
    ],
    { equals: { name: "O'Brien" }, offset: 0, limit: 25 },
  );
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[0]!.path, "?f=json");
  const q = new URL(p.requests[1]!.path, options.layerBase).searchParams;
  assert.equal(q.get("where"), "name = 'O''Brien'");
  assert.equal(q.get("returnGeometry"), "false");
  assert.equal(q.get("outFields"), "objectid,magnitude,name");
  assert.equal(p.output.nextOffset, 1);
  assert.equal(p.output.completion, "more");
  assert.ok(!JSON.stringify(p.output).includes("omit"));
});
test("ArcGIS transfer-limit absence/empty limited page never asserts completeness or loops", async () => {
  assert.equal((await call(1, [metadata, { features: [] }])).output.completion, "unknown");
  const p = await call(1, [metadata, { features: [], exceededTransferLimit: true }]);
  assert.equal(p.output.nextOffset, null);
  assert.equal(p.output.completion, "bounded");
  assert.equal(
    (await call(1, [metadata, { features: [], exceededTransferLimit: false }])).output.completion,
    "complete",
  );
  await assert.rejects(
    call(1, [{ ...metadata, advancedQueryCapabilities: { supportsPagination: false } }]),
    { code: "arcgis-query-unsupported" },
  );
  await assert.rejects(call(1, [metadata, { features: [{ attributes: { objectid: 1 } }] }]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, [{ error: { code: 499, message: "Token required" } }]), {
    code: "provider-invalid-response",
  });
});
test("ArcGIS scalar statistics preflight and wire contract reject unsupported fields/errors", async () => {
  const p = await call(2, [metadata, { features: [{ attributes: { tdas_value: 6.081 } }] }]);
  const q = new URL(p.requests[1]!.path, options.layerBase).searchParams;
  assert.deepEqual(JSON.parse(q.get("outStatistics")!), [
    { statisticType: "avg", onStatisticField: "magnitude", outStatisticFieldName: "tdas_value" },
  ]);
  assert.equal(p.output.value, 6.081);
  await assert.rejects(
    call(2, [
      {
        ...metadata,
        supportsStatistics: false,
        advancedQueryCapabilities: { supportsStatistics: false },
      },
    ]),
    { code: "arcgis-query-unsupported" },
  );
  await assert.rejects(
    call(2, [
      metadata,
      { features: [{ attributes: { tdas_value: 1 } }], exceededTransferLimit: true },
    ]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, [{}], undefined, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(1, [], { equals: { notAllowed: 1 } }), {
    code: "arcgis-query-unsupported",
  });
});
