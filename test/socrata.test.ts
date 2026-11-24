import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { socrataProvider } from "../src/extensions/socrata/operations.ts";

const options = { catalogOrigin: "https://soda.demo.socrata.com", datasetId: "4tka-6guv" };
async function call(index: number, input: unknown, body: unknown, status = 200) {
  const o = socrataProvider.operations[index]!;
  let request: unknown;
  const output = await o.run({
    input: o.input.parse(input),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return {
    output,
    request: request as { path: string; method: string; host: string; body: string },
  };
}
test("Socrata typed SODA3 grouping, literal quoting and bounded page wire", async () => {
  new Extensions({ providerPackages: [socrataProvider] });
  const { output, request } = await call(
    1,
    {
      fields: ["region"],
      equals: { source: "O'Brien" },
      countBy: true,
      pageSize: 2,
      pageNumber: 3,
    },
    [{ region: "x", row_count: "4" }],
  );
  assert.equal(request.path, "/api/v3/views/4tka-6guv/query.json");
  assert.equal(request.method, "POST");
  assert.equal(request.host, options.catalogOrigin);
  assert.deepEqual(JSON.parse(request.body), {
    query:
      "SELECT region, count(*) AS row_count WHERE source = 'O''Brien' GROUP BY region ORDER BY region",
    page: { pageSize: 2, pageNumber: 3 },
    includeSynthetic: false,
  });
  assert.deepEqual(output, {
    rows: [{ region: "x", row_count: "4" }],
    pageNumber: 3,
    limitReached: false,
  });
});
test("Socrata metadata strips attachments and checks pinned dataset identity", async () => {
  const { output } = await call(
    0,
    {},
    {
      id: options.datasetId,
      name: "Demo",
      columns: [],
      metadata: { attachments: [{ url: "https://external.test" }] },
    },
  );
  assert.deepEqual(output, { id: options.datasetId, name: "Demo", columns: [] });
  await assert.rejects(call(0, {}, { id: "wrong", name: "Demo", columns: [] }), {
    code: "provider-invalid-response",
  });
});
test("Socrata rejects raw expressions, oversized and malformed rows and HTTP failures", async () => {
  assert.throws(() => socrataProvider.operations[1]!.input.parse({ fields: ["count(*)"] }));
  await assert.rejects(call(1, { fields: ["region"], pageSize: 1 }, [{}, {}]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { fields: ["region"] }, { error: true }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { fields: ["region"] }, {}, 429), { code: "provider-rate-limited" });
});

test("socrata template validates its exact public origin and credential contract", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/socrata.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts.length, 1);
  assert.equal(t.definition.authentication.method, "static");
});
