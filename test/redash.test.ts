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
import { redashProvider } from "../src/extensions/redash/operations.ts";
import { destination } from "../src/router/router.ts";

const load = (kind: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../src/catalog/templates/redash-${kind}-key.json`, import.meta.url),
      "utf8",
    ),
  );
const template = load("user");
const checked = validateDefinition(
  { ...template.definition, id: "redash-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [redashProvider] });
const config = { apiBase: "https://tenant.invalid/api", keyKind: "user", queryIds: [1] };
function op(name: string) {
  const r = registry.resolve(
    `redash.${name}`,
    { contractMajor: 1, enabled: true, options: config },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const query = {
  id: 1,
  name: "Revenue",
  latest_query_data_id: 2,
  query: "private SQL",
  api_key: "private secret",
  options: { parameters: [{ secret: "private" }] },
};
const result = {
  query_result: {
    id: 2,
    data: {
      columns: [{ name: "amount", type: "float" }],
      rows: [{ amount: 12.5 }, { amount: null }],
    },
    runtime: 0.1,
    retrieved_at: "2026-01-01T00:00:00Z",
    query: "private SQL",
  },
};
const dashboard = {
  id: 1,
  name: "Business",
  slug: "business",
  widgets: [{ id: 1, text: "private", visualization: { id: 2, query } }],
};
const fixtures: Record<string, { path: string; body: unknown }> = {
  "queries.list": {
    path: "/queries",
    body: { count: 50, page: 1, page_size: 25, results: [query] },
  },
  "queries.get": { path: "/queries/1", body: query },
  "queries.cached": { path: "/queries/1/results", body: result },
  "results.get": {
    path: "/query_results/1",
    body: { ...result, query_result: { ...result.query_result, id: 1 } },
  },
  "dashboards.list": {
    path: "/dashboards",
    body: { count: 1, page: 1, page_size: 25, results: [dashboard] },
  },
  "dashboards.get": { path: "/dashboards/business", body: dashboard },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const d of redashProvider.operations)
  test(`${d.name} real-template GET and projection`, async () => {
    const name = d.name.slice(7),
      o = op(name);
    let calls = 0;
    const output = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          const url = destination(definition, req.path, req.host).url;
          assert.equal(url.pathname, `/api${fixtures[name]!.path}`);
          assert.equal(url.searchParams.has("api_key"), false);
          return response(fixtures[name]!.body);
        },
      },
    });
    o.output.parse(output);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(output).includes("private"), false);
    if (name === "queries.cached")
      assert.deepEqual(
        (output as { result: { query_result: { data: unknown } } }).result.query_result.data,
        result.query_result.data,
      );
    if (name === "queries.list") assert.equal((output as { nextPage: number }).nextPage, 2);
  });
test("query-key allowlist and user-inventory separation reject before upstream", async () => {
  for (const [name, opts, input] of [
    ["queries.cached", config, { queryId: 2 }],
    ["queries.list", { ...config, keyKind: "query" }, {}],
    ["results.get", { ...config, keyKind: "query" }, { resultId: 2 }],
  ] as const) {
    const o = op(name);
    await assert.rejects(
      o.run({
        input: o.input.parse(input),
        options: o.options.parse(opts),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            assert.fail("denied before upstream");
          },
        },
      }),
    );
  }
});
test("unsafe selectors and provider pagination bounds rejected", () => {
  assert.equal(
    op("dashboards.get").input.safeParse({ dashboardSlug: "../private" }).success,
    false,
  );
  assert.equal(op("queries.list").input.safeParse({ page_size: 251 }).success, false);
  assert.equal(op("queries.list").input.safeParse({ page: 0 }).success, false);
  assert.equal(
    op("queries.cached").input.safeParse({ queryId: 1, sql: "SELECT anything" }).success,
    false,
  );
});
test("cached absence/HTTP/throttled/malformed failures remain safe single-attempt", async () => {
  const o = op("queries.cached");
  for (const [status, body, code] of [
    [200, {}, "redash-invalid-response"],
    [404, { message: "private no cache" }, "redash-http-error"],
    [403, { message: "private" }, "redash-http-error"],
    [429, { message: "private" }, "redash-rate-limited"],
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
test("query and user keys use the native Key header at only the saved endpoint", () => {
  for (const kind of ["query", "user"]) {
    const t = load(kind);
    assert.deepEqual(
      validateDefinition({ ...t.definition, id: "key-fixture" }, { siteIds: new Set() }).errors,
      [],
    );
    const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
    placeCredential(req, t.definition.credentialPlacement, {
      input: { kind: "token", value: "synthetic" },
    } as StoredCredential);
    assert.deepEqual(req.headers, [["Authorization", "Key synthetic"]]);
  }
  assert.throws(() => destination(definition, "/queries/1", "https://untrusted.invalid/api"));
});

async function readCached(name: "queries.cached" | "results.get", body: unknown) {
  const operation = op(name);
  let calls = 0;
  try {
    const output = await operation.run({
      input: operation.input.parse(operation.example),
      options: operation.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return {
            status: 200,
            headers: [],
            body: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
          };
        },
      },
    });
    operation.output.parse(output);
    return output as { result: { query_result: { data: unknown } } };
  } finally {
    assert.equal(calls, 1);
  }
}

test("Redash cached reads preserve native null and absent column types", async () => {
  const data = {
    columns: [{ name: "text", type: null }, { name: "untyped" }, { name: "typed", type: "string" }],
    rows: [{ text: "ordinary text", untyped: null, typed: "value" }],
  };
  for (const name of ["queries.cached", "results.get"] as const) {
    const output = await readCached(name, { query_result: { id: 1, data } });
    assert.deepEqual(output.result.query_result.data, data);
    await assert.rejects(
      readCached(name, {
        query_result: { id: 1, data: { ...data, columns: [{ name: "text", type: 5 }] } },
      }),
      { code: "redash-invalid-response", upstream: "may-have-been-sent" },
    );
  }
});

test("Redash cached reads reject rounded integer cells including nested JSON", async () => {
  for (const name of ["queries.cached", "results.get"] as const) {
    for (const integer of ["9007199254740992", "9007199254740993", "-9007199254740993"]) {
      for (const row of [{ customer: "RAW_INTEGER" }, { customer: { nested: ["RAW_INTEGER"] } }]) {
        const raw = JSON.stringify({
          query_result: { id: 1, data: { columns: [{ name: "customer" }], rows: [row] } },
        }).replace('"RAW_INTEGER"', integer);
        await assert.rejects(readCached(name, raw), {
          status: 502,
          code: "redash-invalid-response",
          upstream: "may-have-been-sent",
        });
      }
    }
  }
});

test("Redash cached reads retain safe numbers, native JSON and exact string identities", async () => {
  const data = {
    columns: [{ name: "customer", type: null }, { name: "values" }],
    rows: [
      {
        customer: "9007199254740992",
        values: [
          Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER,
          1.25,
          null,
          true,
          { nested: "9007199254740993" },
        ],
      },
      { customer: "9007199254740993", values: [] },
    ],
  };
  for (const name of ["queries.cached", "results.get"] as const) {
    assert.deepEqual(
      (await readCached(name, { query_result: { id: 1, data } })).result.query_result.data,
      data,
    );
  }
});

test("Redash dashboard discovery preserves unknown widgets and reaches the next page", async () => {
  const operation = op("dashboards.list");
  for (const [page, widgets, nextPage] of [
    [1, null, 2],
    [2, [], null],
  ] as const) {
    let calls = 0;
    const output = await operation.run({
      input: operation.input.parse({ page, page_size: 1 }),
      options: operation.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.path, `/dashboards?page=${page}&page_size=1`);
          return response({
            count: 2,
            page,
            page_size: 1,
            results: [{ ...dashboard, widgets }],
          });
        },
      },
    });
    operation.output.parse(output);
    assert.deepEqual(output, {
      httpStatus: 200,
      result: {
        count: 2,
        page,
        page_size: 1,
        results: [{ id: 1, name: "Business", slug: "business", widgets }],
      },
      nextPage,
      limitReached: false,
    });
    assert.equal(calls, 1);
  }
});

test("Redash dashboard detail uses legacy lookup for ordinary and numeric slugs", async () => {
  const operation = op("dashboards.get");
  for (const slug of ["business", "123"]) {
    let calls = 0;
    const output = await operation.run({
      input: operation.input.parse({ dashboardSlug: slug }),
      options: operation.options.parse(config),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.path, `/dashboards/${slug}?legacy=true`);
          return response({ ...dashboard, id: 42, slug });
        },
      },
    });
    operation.output.parse(output);
    assert.equal((output as { result: { id: number } }).result.id, 42);
    assert.equal(calls, 1);
  }
});

test("Redash dashboard detail rejects an unverified changed or conflicting slug", async () => {
  const operation = op("dashboards.get");
  for (const [requested, returned] of [
    ["business", "renamed"],
    ["123", "other-dashboard"],
    ["business", "Business"],
  ]) {
    let calls = 0;
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ dashboardSlug: requested }),
        options: operation.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ ...dashboard, slug: returned });
          },
        },
      }),
      { status: 502, code: "redash-invalid-response", upstream: "may-have-been-sent" },
    );
    assert.equal(calls, 1);
  }
});

test("Redash cached reads enforce row, column and exact result identity bounds", async () => {
  for (const name of ["queries.cached", "results.get"] as const) {
    for (const data of [
      { columns: [], rows: [null] },
      { columns: [], rows: [[]] },
      { columns: [], rows: ["row"] },
      { columns: [], rows: Array.from({ length: 10001 }, () => ({})) },
      { columns: Array.from({ length: 501 }, () => ({ name: "column" })), rows: [] },
    ]) {
      await assert.rejects(readCached(name, { query_result: { id: 1, data } }), {
        status: 502,
        code: "redash-invalid-response",
        upstream: "may-have-been-sent",
      });
    }
    await assert.rejects(
      readCached(
        name,
        '{"query_result":{"id":1,"data":{"columns":[],"rows":[{"cell":{"nested":[1e309]}}]}}}',
      ),
      { status: 502, code: "redash-invalid-response" },
    );
  }
  await assert.rejects(
    readCached("results.get", { query_result: { ...result.query_result, id: 2 } }),
    {
      status: 502,
      code: "redash-invalid-response",
    },
  );
});

test("Redash cached output independently validates nested JSON cell values", () => {
  for (const name of ["queries.cached", "results.get"]) {
    const output = op(name).output;
    const envelope = (cell: unknown) => ({
      httpStatus: 200,
      result: { query_result: { id: 1, data: { columns: [], rows: [{ cell }] } } },
      nextPage: null,
      limitReached: false,
    });
    for (const cell of [
      null,
      true,
      false,
      "text",
      0,
      1.25,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      [],
      {},
      [null, { text: "9007199254740993", values: [true, 0.5] }],
    ]) {
      assert.deepEqual(output.parse(envelope(cell)), envelope(cell));
    }
    for (const cell of [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      1n,
      Symbol("invalid"),
      { [Symbol("invalid")]: "value" },
      () => {},
      new Date(),
      new Map(),
      new Set(),
    ]) {
      assert.equal(output.safeParse(envelope(cell)).success, false);
      assert.equal(output.safeParse(envelope({ nested: [cell] })).success, false);
    }
    assert.equal(output.safeParse(envelope(Array(1))).success, false);
  }
});
