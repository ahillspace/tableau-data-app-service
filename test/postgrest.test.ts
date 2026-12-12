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
import { postgrestProvider } from "../src/extensions/postgrest/operations.ts";
import { destination } from "../src/router/router.ts";

const load = (id: string) =>
  JSON.parse(readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"));
const template = load("supabase-publishable-key");
const checked = validateDefinition(
  { ...template.definition, id: "rest-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const config = {
  apiBase: "https://tenant.invalid/rest/v1",
  tables: [{ schema: "public", table: "sales", columns: ["id", "amount", "category"] }],
};
const registry = new Extensions({ providerPackages: [postgrestProvider] });
function op(name: string) {
  const r = registry.resolve(
    `postgrest.rows.${name}`,
    { contractMajor: 1, enabled: true, options: config },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const reply = (body: unknown, range = "0-1/5", applied = "count=exact", status = 206) => ({
  status,
  headers: [
    ["Content-Range", range],
    ["Preference-Applied", applied],
  ] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
test("registered PostgREST list uses profile/projection/order and native range/count", async () => {
  const o = op("list");
  let calls = 0;
  const result = await o.run({
    input: o.input.parse({
      ...(o.example as object),
      count: "exact",
      filters: [{ column: "category", operator: "in", value: ["a,b", 'x"y', "z\\w"] }],
    }),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        calls++;
        assert.equal(req.method, "GET");
        const url = destination(definition, req.path, req.host).url;
        assert.equal(url.pathname, "/rest/v1/sales");
        assert.equal(url.searchParams.get("select"), "id,amount");
        assert.equal(url.searchParams.get("order"), "id.asc");
        assert.equal(url.searchParams.get("category"), 'in.("a,b","x\\"y","z\\\\w")');
        assert.ok(req.headers?.some(([k, v]) => k === "Accept-Profile" && v === "public"));
        assert.ok(req.headers?.some(([k, v]) => k === "Prefer" && v === "count=exact"));
        return reply([
          { id: 1, amount: 2, private: "secret" },
          { id: 2, amount: null },
        ]);
      },
    },
  });
  o.output.parse(result);
  assert.equal(calls, 1);
  assert.deepEqual((result as { rows: unknown }).rows, [
    { id: 1, amount: 2 },
    { id: 2, amount: null },
  ]);
  assert.equal((result as { total: string }).total, "5");
  assert.equal((result as { hasMore: boolean }).hasMore, true);
  assert.equal((result as { nextOffset: number }).nextOffset, 2);
});
test("short server-capped pages advance by actual Content-Range, estimates never prove exhaustion", async () => {
  const o = op("list");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return reply([{ id: 1 }], "0-0/1", "count=planned");
      },
    },
  });
  assert.equal((result as { hasMore: unknown }).hasMore, null);
  assert.equal((result as { nextOffset: number }).nextOffset, 1);
  assert.equal((result as { countKind: string }).countKind, "planned");
});
test("HEAD count does not parse a body and preserves very large totals", async () => {
  const o = op("count");
  const result = await o.run({
    input: o.input.parse({
      ...(o.example as object),
      filters: [{ column: "category", operator: "eq", value: 'A+B & "C",D' }],
    }),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(req.method, "HEAD");
        assert.equal(
          new URL(req.path, "https://tenant.invalid").searchParams.get("category"),
          'eq.A+B & "C",D',
        );
        assert.equal(new URL(req.path, "https://tenant.invalid").searchParams.get("limit"), "0");
        return { ...reply(null, "*/9007199254740993"), body: Readable.from([]) };
      },
    },
  });
  assert.equal((result as { total: string }).total, "9007199254740993");
  o.output.parse(result);
});
test("exact empty page, unknown counts and unconfirmed count preferences stay distinct", async () => {
  const o = op("list");
  for (const [range, applied, expected] of [
    ["*/0", "count=exact", false],
    ["0-0/*", "", null],
    ["0-0/1", "", null],
  ] as const) {
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return reply(range === "*/0" ? [] : [{ id: 1 }], range, applied);
        },
      },
    });
    assert.equal((result as { hasMore: unknown }).hasMore, expected);
  }
});
test("schema/table/column allowlists reject before any upstream call", async () => {
  const o = op("list");
  for (const value of [
    { ...(o.example as object), schema: "auth" },
    { ...(o.example as object), table: "users" },
    { ...(o.example as object), columns: ["private"] },
    { ...(o.example as object), filters: [{ column: "private", operator: "eq", value: 1 }] },
    { ...(o.example as object), order: [{ column: "private", direction: "asc" }] },
  ]) {
    await assert.rejects(
      o.run({
        input: o.input.parse(value),
        options: o.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            assert.fail("must reject before request");
          },
        },
      }),
    );
  }
});
test("unsafe names, embedding and endpoint expansion rejected", () => {
  const o = op("list");
  for (const columns of [["*"], ["secret:password"], ["other(id)"], ["id::text"]])
    assert.equal(o.input.safeParse({ ...(o.example as object), columns }).success, false);
  assert.equal(
    o.options.safeParse({ ...config, apiBase: "https://user:pass@tenant.invalid/rest/v1" }).success,
    false,
  );
  assert.throws(() => destination(definition, "/sales", "https://other.invalid/rest/v1"));
});
test("malformed ranges, failed HTTP and throttling fail safely without replay", async () => {
  const o = op("list");
  for (const [status, body, range, code] of [
    [200, {}, "0-0/1", "postgrest-invalid-response"],
    [200, [{ id: 1 }], "0-2/3", "postgrest-invalid-response"],
    [416, { message: "secret" }, "*/1", "postgrest-http-error"],
    [429, { message: "secret" }, "*/1", "postgrest-rate-limited"],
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
            return reply(body, range, "", status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("secret"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("templates distinguish current gateway API keys and user JWT authorization", () => {
  for (const id of [
    "postgrest-jwt",
    "supabase-publishable-key",
    "supabase-secret-key",
    "supabase-user-jwt",
  ]) {
    const t = load(id);
    assert.deepEqual(
      validateDefinition({ ...t.definition, id: "auth-fixture" }, { siteIds: new Set() }).errors,
      [],
    );
    const request = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
    const pair = id === "supabase-user-jwt";
    const key = id === "supabase-secret-key" ? "sb_secret_synthetic" : "sb_publishable_synthetic";
    placeCredential(request, t.definition.credentialPlacement, {
      input: pair
        ? { kind: "basic", username: key, password: "Bearer user.jwt.synthetic" }
        : { kind: "token", value: id === "postgrest-jwt" ? "user.jwt.synthetic" : key },
    } as StoredCredential);
    if (pair)
      assert.deepEqual(request.headers, [
        ["apikey", key],
        ["Authorization", "Bearer user.jwt.synthetic"],
      ]);
    else if (id === "postgrest-jwt")
      assert.deepEqual(request.headers, [["authorization", "Bearer user.jwt.synthetic"]]);
    else assert.deepEqual(request.headers, [["apikey", key]]);
  }
});

test("reserved PostgREST column filters coexist with projection, order and paging", async () => {
  const columns = ["select", "columns", "on_conflict", "order", "limit", "offset", "and", "or"];
  const configWithReserved = { ...config, tables: [{ schema: "public", table: "sales", columns }] };
  for (const name of ["list", "count"]) {
    const o = op(name);
    let calls = 0;
    await o.run({
      input: o.input.parse({
        schema: "public",
        table: "sales",
        filters: columns.flatMap((column) => [
          { column, operator: "eq", value: 'a,b.(c) "d" \\ e' },
          { column, operator: "in", value: ["x,y", 'z"w', "q\\r"] },
        ]),
        ...(name === "list" ? { columns, order: [{ column: "order" }], limit: 7, offset: 3 } : {}),
      }),
      options: o.options.parse(configWithReserved),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          const q = new URL(req.path, config.apiBase).searchParams;
          for (const column of columns) {
            assert.deepEqual(q.getAll(`"${column}"`), [
              'eq.a,b.(c) "d" \\ e',
              'in.("x,y","z\\"w","q\\\\r")',
            ]);
          }
          assert.equal(q.get("select"), name === "list" ? columns.join(",") : "select");
          assert.equal(q.get("limit"), name === "list" ? "7" : "0");
          assert.equal(q.get("order"), name === "list" ? "order.asc" : null);
          assert.equal(q.get("offset"), name === "list" ? "3" : null);
          return { ...reply([], "*/0"), body: Readable.from(name === "list" ? ["[]"] : []) };
        },
      },
    });
    assert.equal(calls, 1);
  }
});
