import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type {
  ConnectionDefinition,
  OutgoingRequest,
  StoredCredential,
} from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { metabaseProvider } from "../src/extensions/metabase/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/metabase-api-key.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "mb-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [metabaseProvider] });
const config = { apiBase: "https://tenant.invalid/api", queryCardIds: [1] };
function op(name: string) {
  const r = registry.resolve(
    `metabase.${name}`,
    { contractMajor: 1, enabled: true, options: config },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const dataset = {
  rows: [[1, "0.10"]],
  cols: [
    { name: "id", base_type: "type/Integer" },
    { name: "amount", base_type: "type/Text" },
  ],
};
const fixtures: Record<string, { path: string; body: unknown }> = {
  "collections.list": {
    path: "/collection",
    body: [{ id: 1, name: "Reports", personal_owner_id: 123 }],
  },
  "collections.items": {
    path: "/collection/1/items",
    body: {
      data: [{ id: 1, name: "Revenue", model: "card", dataset_query: { secret: "private" } }],
      total: 1,
      limit: 50,
      offset: 0,
    },
  },
  "cards.get": {
    path: "/card/1",
    body: { id: 1, name: "Revenue", dataset_query: { native: { query: "private" } } },
  },
  "dashboards.get": {
    path: "/dashboard/1",
    body: {
      id: 1,
      name: "Business",
      dashcards: [{ id: 2, card_id: 1, card: { dataset_query: "private" } }],
    },
  },
  "cards.query": {
    path: "/card/1/query",
    body: { status: "completed", data: dataset, row_count: 1, cached: true },
  },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const d of metabaseProvider.operations)
  test(`${d.name} real template route and projection`, async () => {
    const name = d.name.slice(9),
      o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, name === "cards.query" ? "POST" : "GET");
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            `/api${fixtures[name]!.path}`,
          );
          if (name === "cards.query")
            assert.deepEqual(JSON.parse(req.body as string), {
              parameters: [],
              ignore_cache: false,
            });
          return response(fixtures[name]!.body);
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("private"), false);
  });
test("card execution denied before request unless bound; raw query overrides rejected", async () => {
  const o = op("cards.query");
  await assert.rejects(
    o.run({
      input: o.input.parse({ cardId: 2 }),
      options: o.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("not requested");
        },
      },
    }),
  );
  assert.equal(
    o.input.safeParse({ cardId: 1, dataset_query: { native: "anything" } }).success,
    false,
  );
});
test("Metabase successful HTTP query failures and truncated results stay explicit", async () => {
  const o = op("cards.query");
  for (const [body, outcome] of [
    [{ status: "failed", data: null, error: "private" }, "error"],
    [{ status: "completed", data: { ...dataset, rows_truncated: 10000 }, row_count: 1 }, "partial"],
  ] as const) {
    const result = await o.run({
      input: o.input.parse({ cardId: 1 }),
      options: o.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response(body);
        },
      },
    });
    assert.equal((result as { outcome: string }).outcome, outcome);
    assert.equal(JSON.stringify(result).includes("private"), false);
  }
});
test("metadata malformed/HTTP/rate failures are safe single-attempt", async () => {
  const o = op("cards.get");
  for (const [status, body, code] of [
    [200, {}, "metabase-invalid-response"],
    [403, { message: "private" }, "metabase-http-error"],
    [429, { message: "private" }, "metabase-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(body, status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("API key placement and saved endpoint binding", () => {
  const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic" },
  } as StoredCredential);
  assert.deepEqual(req.headers, [["X-API-Key", "synthetic"]]);
  assert.throws(() => destination(definition, "/card/1", "https://other.invalid/api"));
  assert.equal(
    op("cards.get").options.safeParse({
      ...config,
      apiBase: "https://user:pass@tenant.invalid/api",
    }).success,
    false,
  );
  assert.equal(op("cards.get").input.safeParse({ cardId: "../private" }).success, false);
});
