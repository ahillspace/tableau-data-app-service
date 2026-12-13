import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { arcgisfeaturesProvider as provider } from "../src/extensions/arcgis-features/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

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
          body: Readable.from([
            typeof bodies[requests.length - 1] === "string"
              ? (bodies[requests.length - 1] as string)
              : JSON.stringify(bodies[requests.length - 1]),
          ]),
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

test("ArcGIS retains exact 64-bit attributes and refuses lossy numeric filters/statistics", async () => {
  const layer = {
    ...metadata,
    fields: metadata.fields.map((f) =>
      f.name === "magnitude" ? { ...f, type: "esriFieldTypeBigInteger" } : f,
    ),
  };
  const p = await call(1, [
    layer,
    '{"features":[{"attributes":{"objectid":1,"magnitude":9007199254740993,"name":"9007199254740993"}}],"exceededTransferLimit":false}',
  ]);
  assert.deepEqual(p.output.rows, [
    { objectid: 1, magnitude: "9007199254740993", name: "9007199254740993" },
  ]);
  for (const n of [1, 2]) {
    assert.equal(
      provider.operations[n]!.input.safeParse({
        equals: { magnitude: Number("9007199254740993") },
        ...(n === 2 ? { field: "magnitude", statistic: "max" } : {}),
      }).success,
      false,
    );
  }
  await assert.rejects(
    call(2, [layer, '{"features":[{"attributes":{"tdas_value":9007199254740993}}]}'], {
      field: "magnitude",
      statistic: "max",
    }),
    { code: "provider-invalid-response" },
  );
  for (const value of [1.25, Number.MAX_SAFE_INTEGER, "9007199254740993"]) {
    const result = await call(2, [layer, { features: [{ attributes: { tdas_value: 1.25 } }] }], {
      equals: { magnitude: value },
      field: "magnitude",
      statistic: "max",
    });
    const query = new URL(result.requests[1]!.path, options.layerBase).searchParams;
    assert.equal(
      query.get("where"),
      `magnitude = ${typeof value === "string" ? `'${value}'` : value}`,
    );
    assert.equal(result.output.value, 1.25);
  }
});

test("ArcGIS HTTP rejects unsafe numeric equalities before metadata and preserves supported values", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [provider]);
  t.after(() => f.close());
  const names = ["arcgis-features.rows.query", "arcgis-features.statistics.query"];
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "arcgis",
      displayName: "ArcGIS fixture",
      ownership: "shared",
      authentication: { method: "none" },
      credentialPlacement: { kind: "bearer" },
      apiHosts: [options.layerBase],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        names.map((name) => [name, { enabled: true, contractMajor: 1, options }]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: URL[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "geo.example.invalid") return original(url, init);
    sent.push(url);
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        url.pathname.endsWith("/query")
          ? url.searchParams.has("outStatistics")
            ? '{"features":[{"attributes":{"tdas_value":1.25}}]}'
            : '{"features":[{"attributes":{"objectid":1,"magnitude":9007199254740993,"name":"9007199254740993"}}],"exceededTransferLimit":false}'
          : JSON.stringify(metadata),
      ]),
    };
  });
  for (const name of names) {
    const extra = name.endsWith("statistics.query") ? ',"field":"magnitude","statistic":"max"' : "";
    for (const literal of [
      "9007199254740993",
      "-9007199254740993",
      "9007199254740993.0",
      "9.007199254740993e15",
    ]) {
      const response = await fetch(`${f.origin}/v1/capabilities/arcgis/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
        },
        body: `{"input":{"equals":{"magnitude":${literal}}${extra}}}`,
      });
      assert.equal(response.status, 400, await response.clone().text());
      assert.equal((await response.json()).error.code, "invalid-request");
      assert.equal(sent.length, 0);
    }
  }
  for (const name of names) {
    for (const value of [1.25, Number.MAX_SAFE_INTEGER, "9007199254740993"]) {
      const response = await f.call(`/v1/capabilities/arcgis/${name}`, {
        bearer: f.app.bearer,
        body: {
          input: {
            equals: { magnitude: value },
            ...(name.endsWith("statistics.query") ? { field: "magnitude", statistic: "max" } : {}),
          },
        },
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(
        sent.at(-1)!.searchParams.get("where"),
        `magnitude = ${typeof value === "string" ? `'${value}'` : value}`,
      );
      const result = (await response.json()).result;
      if (name.endsWith("statistics.query")) assert.equal(result.value, 1.25);
      else
        assert.deepEqual(result.rows, [
          { objectid: 1, magnitude: "9007199254740993", name: "9007199254740993" },
        ]);
    }
  }
});
