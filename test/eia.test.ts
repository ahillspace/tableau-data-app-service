import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { eiaProvider } from "../src/extensions/eia/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { route: "electricity/retail-sales" };
async function call(n: number, body: unknown, status = 200, input?: unknown) {
  const op = eiaProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input ?? op.example),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { output, request };
}
test("EIA sealed query-key template, metadata/facet paths and no request echo", async () => {
  new Extensions({ providerPackages: [eiaProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/eia.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.credentialPlacement, { kind: "query", name: "api_key" });
  const meta = await call(0, {
    response: { id: "retail-sales", data: { price: { units: "cents per kilowatthour" } } },
    request: { params: { api_key: "fixture-secret" } },
  });
  assert.equal(meta.request?.path, "/v2/electricity/retail-sales/");
  assert.ok(!JSON.stringify(meta.output).includes("fixture-secret"));
  const facet = await call(1, {
    response: { totalFacets: "1", facets: [{ id: "RES", name: "residential" }] },
  });
  assert.equal(facet.request?.path, "/v2/electricity/retail-sales/facet/sectorid/");
});
test("EIA data pagination encodes repeated filters, stable explicit sorts and retains strings/warnings", async () => {
  const body = {
    response: {
      total: "24",
      dateFormat: "YYYY-MM",
      frequency: "monthly",
      data: [{ period: "2025-01", price: "12.70", "price-units": "cents per kilowatthour" }],
    },
    warning: "parameter out of range",
    description: "Use offset",
  };
  const { output, request } = await call(2, body);
  assert.deepEqual(output, body);
  assert.equal(request?.method, "GET");
  assert.equal(request?.host, "https://api.eia.gov");
  const q = new URL(request!.path, request!.host).searchParams;
  assert.deepEqual(q.getAll("data[]"), ["price"]);
  assert.deepEqual(q.getAll("facets[stateid][]"), ["CO"]);
  assert.equal(q.get("sort[2][column]"), "sectorid");
  assert.equal(q.get("length"), "12");
  assert.equal(q.has("api_key"), false);
});
test("EIA quarterly queries serialize quarter bounds and accept coarser annual bounds", async () => {
  const op = eiaProvider.operations[2]!;
  const input = {
    ...(op.example as object),
    frequency: "quarterly",
    start: "2025-Q1",
    end: "2025-Q4",
  };
  const { request } = await call(
    2,
    {
      response: {
        total: 0,
        dateFormat: "YYYY-Qn",
        frequency: "quarterly",
        data: [],
      },
    },
    200,
    input,
  );
  const query = new URL(request!.path, request!.host).searchParams;
  assert.equal(query.get("start"), input.start);
  assert.equal(query.get("end"), input.end);
  assert.ok(op.input.safeParse({ ...input, start: "2024", end: "2025" }).success);
  for (const change of [
    { start: "2025-Q0" },
    { end: "2025-Q5" },
    { frequency: "monthly" },
    { end: "2025-12" },
  ])
    assert.equal(op.input.safeParse({ ...input, ...change }).success, false);
});
test("EIA fixed route, bounded output and semantic/HTTP failures", async () => {
  assert.throws(() => eiaProvider.operations[0]!.options.parse({ route: "../other" }));
  assert.throws(() =>
    eiaProvider.operations[2]!.input.parse({
      ...(eiaProvider.operations[2]!.example as object),
      length: 5001,
    }),
  );
  await assert.rejects(call(2, { error: "invalid" }), { code: "provider-invalid-response" });
  await assert.rejects(
    call(2, { response: { total: "1", dateFormat: "YYYY-MM", frequency: "daily", data: [] } }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
