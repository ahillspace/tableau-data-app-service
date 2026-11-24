import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { z } from "zod";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/eurostat.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { searchOutput } from "../src/extensions/eurostat/catalogue.ts";
import { metadataSchema, rowsSchema } from "../src/extensions/eurostat/cube.ts";
import { eurostatProvider } from "../src/extensions/eurostat/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const base = template.definition.apiHosts[0];
const selection = {
  dataset: "demo_pjan",
  filters: { geo: ["DE", "FR"], sex: ["T"] },
  time: { kind: "periods", values: ["2021", "2022"] },
};
const data = {
  class: "dataset",
  version: "2.0",
  label: "Population",
  source: "ESTAT",
  updated: "2026-10-01",
  id: ["geo", "time"],
  size: [2, 2],
  dimension: {
    geo: {
      label: "Geography",
      category: { index: { FR: 1, DE: 0 }, label: { DE: "Germany", FR: "France" } },
    },
    time: { category: { index: ["2021", "2022"] } },
  },
  value: { "0": 0, "2": 42, "3": null },
  status: { "1": "m", "2": "p" },
};
function operation(name: string) {
  const op = eurostatProvider.operations.find((o) => o.name === "eurostat." + name);
  assert.ok(op);
  return op;
}
const outputs = {
  "datasets.search": searchOutput,
  "datasets.describe": metadataSchema,
  "observations.query": rowsSchema,
};
async function invoke<K extends keyof typeof outputs>(
  name: K,
  input: unknown,
  text: string,
  inspect?: (req: ProviderRequest) => void,
  status = 200,
) {
  const op = operation(name);
  const value = await op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(300),
    upstream: {
      async request(req) {
        assert.equal(req.method, "GET");
        assert.equal(req.host, base);
        assert.equal(req.body, undefined);
        assert.ok(!req.headers?.find(([name]) => name.toLowerCase() === "authorization"));
        inspect?.(req);
        return { status, headers: [], body: Readable.from([text]) };
      },
    },
  });
  return outputs[name].parse(op.output.parse(value)) as z.output<(typeof outputs)[K]>;
}
test("Eurostat templates, examples and scope use only its public dissemination base", () => {
  assert.doesNotThrow(() => loadCatalog([template]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [eurostatProvider] }));
  for (const op of eurostatProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  const schema = operation("observations.query").input;
  for (const edit of [
    { dataset: "../admin" },
    { geoLevel: "country" },
    { filters: { lasttimeperiod: ["3"] } },
    { filters: { format: ["CSV"] } },
    { time: { kind: "range" } },
    { host: "https://other.invalid" },
  ])
    assert.equal(schema.safeParse({ ...selection, ...edit }).success, false);
});
test("Eurostat catalog handles quoted fields, alternate tree placements and bounded unique match pages", async () => {
  const toc = [
    '"title"\t"code"\t"type"\t"last update of data"\t"last table structure change"\t"data start"\t"data end"\t"values"',
    '" Demographics"\t"demo"\t"folder"\t" "\t" "\t" "\t" "\t',
    '" Population ""annual""\tdata"\t"demo_pjan"\t"dataset"\t"11.11.2026"\t" "\t"1970"\t"2025"\t100',
    '" Population annual"\t"demo_pjan"\t"dataset"\t"11.11.2026"\t" "\t"1970"\t"2025"\t100',
    '" Population by city"\t"demo_city"\t"table"\t" "\t" "\t"2010"\t"2025"\t10',
  ].join("\r\n");
  const result = await invoke("datasets.search", { query: "population", limit: 1 }, toc, (r) =>
    assert.equal(r.path, "/catalogue/toc/txt?lang=en"),
  );
  assert.equal(result.total, 2);
  assert.equal(result.nextOffset, 1);
  assert.deepEqual(result.matches[0], {
    title: 'Population "annual"\tdata',
    code: "demo_pjan",
    kind: "dataset",
    dataUpdated: "11.11.2026",
    structureUpdated: null,
    firstPeriod: "1970",
    lastPeriod: "2025",
    values: 100,
  });
  const next = await invoke(
    "datasets.search",
    { query: "population", limit: 1, offset: 1, lang: "fr" },
    toc,
    (r) => assert.equal(r.path, "/catalogue/toc/txt?lang=fr"),
  );
  assert.equal(next.matches[0]?.code, "demo_city");
  assert.equal(next.nextOffset, null);
  await assert.rejects(
    invoke("datasets.search", { query: "one" }, "unrecognized header"),
    (e: unknown) => e instanceof ServiceError && e.code === "eurostat-invalid-response",
  );
});
test("Eurostat decodes sparse positions in declared dimension order, preserving zero, missing and flagged cells", async () => {
  const result = await invoke("observations.query", selection, JSON.stringify(data), (r) => {
    const q = new URL(base + r.path);
    assert.equal(q.pathname, "/eurostat/api/dissemination/statistics/1.0/data/demo_pjan");
    assert.deepEqual(q.searchParams.getAll("geo"), ["DE", "FR"]);
    assert.deepEqual(q.searchParams.getAll("time"), ["2021", "2022"]);
    assert.equal(q.searchParams.get("lastTimePeriod"), null);
  });
  assert.deepEqual(result.rows, [
    { coordinates: { geo: "DE", time: "2021" }, value: 0, status: null },
    { coordinates: { geo: "DE", time: "2022" }, value: null, status: "m" },
    { coordinates: { geo: "FR", time: "2021" }, value: 42, status: "p" },
    { coordinates: { geo: "FR", time: "2022" }, value: null, status: null },
  ]);
  assert.deepEqual(result.dimensions[0]?.categories, [
    { code: "DE", label: "Germany" },
    { code: "FR", label: "France" },
  ]);
  const meta = await invoke(
    "datasets.describe",
    { dataset: "demo_pjan" },
    JSON.stringify(data),
    (r) => assert.match(r.path, /lastTimePeriod=1/),
  );
  assert.equal(Object.hasOwn(meta, "rows"), false);
  assert.equal(meta.cellCount, 4);
  assert.equal(meta.source, "ESTAT");
  const dense = await invoke(
    "observations.query",
    selection,
    JSON.stringify({ ...data, value: [4, 3, null, 0], status: "e" }),
  );
  assert.deepEqual(
    dense.rows.map((r) => [r.value, r.status]),
    [
      [4, "e"],
      [3, "e"],
      [null, "e"],
      [0, "e"],
    ],
  );
});
test("Eurostat rejects malformed positional data, row overflow and asynchronous results without rendering zero-filled success", async () => {
  for (const edit of [
    { size: [2] },
    { size: [2, 3] },
    { value: { "4": 9 } },
    { value: [1] },
    { status: { "01": "p" } },
    { dimension: { ...data.dimension, geo: { category: { index: { DE: 0, FR: 0 } } } } },
  ])
    await assert.rejects(
      invoke("observations.query", selection, JSON.stringify({ ...data, ...edit })),
      (e: unknown) => e instanceof ServiceError && e.code === "eurostat-invalid-response",
    );
  for (const status of [200, 413])
    await assert.rejects(
      invoke(
        "observations.query",
        selection,
        JSON.stringify({
          warning: { status: 413, label: "ASYNCHRONOUS_RESPONSE. Please try again later." },
        }),
        undefined,
        status,
      ),
      (e: unknown) => e instanceof ServiceError && e.code === "eurostat-query-pending",
    );
  const large = {
    ...data,
    id: ["area"],
    size: [5001],
    dimension: { area: { category: { index: Array.from({ length: 5001 }, (_, i) => String(i)) } } },
    value: {},
    status: {},
  };
  await assert.rejects(
    invoke("observations.query", selection, JSON.stringify(large)),
    (e: unknown) => e instanceof ServiceError && e.code === "eurostat-query-too-large",
  );
  assert.equal(
    (await invoke("datasets.describe", selection, JSON.stringify(large))).cellCount,
    5001,
  );
});
