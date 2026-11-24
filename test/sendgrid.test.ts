import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { sendgridProvider } from "../src/extensions/sendgrid/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/sendgrid-api-key.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "sg-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [sendgridProvider] });
const stats = [
  { date: "2026-01-01", stats: [{ metrics: { requests: 10, delivered: 9, unique_opens: 3 } }] },
];
const fixtures: Record<string, { path: string; body: unknown }> = {
  "stats.global": { path: "/stats", body: stats },
  "stats.categories": { path: "/categories/stats", body: stats },
  "categories.list": { path: "/categories", body: [{ category: "newsletter" }] },
  "subusers.list": {
    path: "/subusers",
    body: [
      { id: 12, username: "team", disabled: false, region: "eu", email: "private@example.invalid" },
    ],
  },
  "scopes.get": { path: "/scopes", body: { scopes: ["stats.read", "categories.read"] } },
};
function op(name: string) {
  const r = registry.resolve(
    `sendgrid.${name}`,
    { contractMajor: 1, enabled: true, options: {} },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const d of sendgridProvider.operations)
  test(`${d.name} registered wire contract`, async () => {
    const name = d.name.slice(9),
      o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.host, "https://api.sendgrid.com/v3");
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            `/v3${fixtures[name]!.path}`,
          );
          if (name === "stats.categories")
            assert.deepEqual(
              new URL(req.path, "https://api.sendgrid.com").searchParams.getAll("categories"),
              ["newsletter"],
            );
          return response(fixtures[name]!.body);
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("private@"), false);
    if (name.startsWith("stats.")) assert.deepEqual((result as { result: unknown }).result, stats);
  });
test("on-behalf-of fixed context and subuser inventory separation", async () => {
  const o = op("stats.global");
  await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse({ onBehalfOf: "team" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.ok(req.headers?.some(([k, v]) => k === "on-behalf-of" && v === "team"));
        return response(stats);
      },
    },
  });
  const sub = op("subusers.list");
  await assert.rejects(
    sub.run({
      input: sub.input.parse({}),
      options: sub.options.parse({ onBehalfOf: "team" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("not sent");
        },
      },
    }),
  );
});
test("offset candidate only on a full page; no total inferred", async () => {
  const o = op("categories.list");
  const result = await o.run({
    input: o.input.parse({ limit: 1, offset: 20 }),
    options: o.options.parse({}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response([{ category: "newsletter" }]);
      },
    },
  });
  assert.equal((result as { nextOffset: number }).nextOffset, 21);
});
test("invalid ranges, region expansion and unsafe context rejected", () => {
  const o = op("stats.global");
  assert.equal(
    o.input.safeParse({ start_date: "2026-01-07", end_date: "2026-01-01" }).success,
    false,
  );
  assert.equal(
    o.input.safeParse({ start_date: "2026-01-01", end_date: "2028-01-01" }).success,
    false,
  );
  assert.equal(o.options.safeParse({ onBehalfOf: "x\r\nInjected: x" }).success, false);
  assert.throws(() => destination(definition, "/stats", "https://api.eu.sendgrid.com/v3"));
});
test("safe failures without replay", async () => {
  const o = op("stats.global");
  for (const [status, body, code] of [
    [200, {}, "sendgrid-invalid-response"],
    [403, { errors: [{ message: "private" }] }, "sendgrid-http-error"],
    [429, { message: "private" }, "sendgrid-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse({}),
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
