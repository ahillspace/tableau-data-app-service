import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { ckanProvider } from "../src/extensions/ckan/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { catalogOrigin: "https://demo.ckan.org" };
async function call(
  name: string,
  input: unknown,
  body: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = ckanProvider.operations.find((o) => o.name === name)!;
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
}
test("CKAN registration and four bounded read contracts", async () => {
  new Extensions({ providerPackages: [ckanProvider] });
  const dataset = {
    id: "id",
    name: "name",
    title: "Title",
    resources: [{ id: "r", url: "https://untrusted.test" }],
  };
  for (const [name, input, result] of [
    ["ckan.datasets.search", { query: "water" }, { count: 1, results: [dataset] }],
    ["ckan.datasets.get", { id: "name" }, dataset],
    ["ckan.resources.get", { id: "r" }, { id: "r", url: "https://untrusted.test" }],
    [
      "ckan.datastore.search",
      { resourceId: "r", fields: ["_id"], filters: { name: "a&b" } },
      { resource_id: "r", fields: [{ id: "_id", type: "int" }], records: [{ _id: 1 }], total: 1 },
    ],
  ] as const) {
    const v = await call(name, input, { success: true, result }, (r) => {
      assert.equal(r.method, "GET");
      assert.equal(r.host, options.catalogOrigin);
      assert.ok(r.path.startsWith("/api/3/action/"));
      if (name.endsWith("datastore.search")) {
        const q = new URL(r.path, options.catalogOrigin).searchParams;
        assert.equal(q.get("filters"), '{"name":"a&b"}');
        assert.equal(q.get("sort"), "_id asc");
      }
    });
    assert.ok(!JSON.stringify(v).includes("untrusted.test"));
  }
});
test("CKAN HTTP200 action failure, malformed and HTTP429 remain failures without retries", async () => {
  await assert.rejects(
    call("ckan.resources.get", { id: "r" }, { success: false, error: { message: "private" } }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call("ckan.resources.get", { id: "r" }, { success: true, result: {} }), {
    code: "provider-invalid-response",
  });
  let calls = 0;
  await assert.rejects(
    call("ckan.resources.get", { id: "r" }, {}, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
  assert.throws(() =>
    ckanProvider.operations[3]!.input.parse({ resourceId: "r", fields: ["x"], limit: 1001 }),
  );
});

test("ckan template validates its exact public origin and credential contract", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/ckan.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts.length, 1);
  assert.equal(t.definition.authentication.method, "none");
});
