import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { clickhouseProvider } from "../src/extensions/clickhouse/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (name: string) => {
  const o = clickhouseProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
const apiOrigin = "https://database.example:8443";
const options = { apiOrigin, database: "analytics" };
const queryId = "12345678-1234-4234-8234-123456789abc";
const query = "SELECT count() AS count FROM orders WHERE region={region:String}";
const result = {
  meta: [{ name: "count", type: "UInt64" }],
  data: [{ count: "9007199254740993" }],
  rows: 1,
  statistics: { elapsed: 0.1, rows_read: 10, bytes_read: 100 },
};
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (r: ProviderRequest) => void,
  headers: [string, string][] = [],
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(
      name === "clickhouse.query" ? { ...options, query, rowLimit: 100 } : options,
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return {
          status: 200,
          headers,
          body: Readable.from([typeof value === "string" ? value : JSON.stringify(value)]),
        };
      },
    },
  });
}
test("ClickHouse seals database Basic auth, exposes four read operations and requires operator-bound SQL", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/clickhouse.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  new Extensions({ providerPackages: [clickhouseProvider] });
  const r = { target: "/", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "basic", username: "reader", password: "fixture" },
  });
  assert.deepEqual(r.headers, [
    ["authorization", `Basic ${Buffer.from("reader:fixture").toString("base64")}`],
  ]);
  assert.equal(op("clickhouse.query").input.safeParse({ sql: "DROP TABLE orders" }).success, false);
  assert.equal(
    op("clickhouse.query").options.safeParse({ ...options, query: "INSERT INTO orders VALUES (1)" })
      .success,
    false,
  );
  assert.equal(
    op("clickhouse.query").options.safeParse({
      ...options,
      query,
      apiOrigin: "https://user@evil.example",
    }).success,
    false,
  );
});
test("ClickHouse exact native POST uses parameter encoding, query ID and protective server settings", async () => {
  let request: ProviderRequest | undefined;
  const data = await invoke(
    "clickhouse.query",
    { queryId, parameters: { region: "West' OR 1=1 -- &x=1" } },
    result,
    (r) => {
      request = r;
    },
  );
  assert.equal(request?.host, apiOrigin);
  assert.equal(request?.method, "POST");
  assert.equal(request?.body, query);
  const params = new URL(request!.path, "https://unit.invalid").searchParams;
  for (const [k, v] of Object.entries({
    readonly: "1",
    max_result_rows: "100",
    max_result_bytes: "4194304",
    result_overflow_mode: "throw",
    wait_end_of_query: "1",
    max_execution_time: "30",
    default_format: "JSON",
    query_id: queryId,
    database: "analytics",
    param_region: "West' OR 1=1 -- &x=1",
  }))
    assert.equal(params.get(k), v);
  assert.deepEqual(data, { queryId, outcome: "success", exceptionCode: null, result });
});
test("ClickHouse parameter text preserves controls and literal escape sequences", async () => {
  for (const [value, escaped] of [
    ["abc\t123", "abc\\t123"],
    ["abc\\t123", "abc\\\\t123"],
    ["line\nnext\r\n", "line\\nnext\\r\\n"],
    ["nul\0back\bform\f", "nul\\0back\\bform\\f"],
    ["\\N", "\\\\N"],
    ["9007199254740993", "9007199254740993"],
    ["West' & +%= 雪", "West' & +%= 雪"],
  ]) {
    const requests: ProviderRequest[] = [];
    const actual = await invoke(
      "clickhouse.query",
      { queryId, parameters: { region: value } },
      result,
      (request) => requests.push(request),
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.body, query);
    const params = new URL(requests[0]!.path, apiOrigin).searchParams;
    assert.equal(params.get("param_region"), escaped);
    assert.deepEqual(actual, { queryId, outcome: "success", exceptionCode: null, result });
  }
});
test("ClickHouse discovery uses fixed metadata SQL and named parameters", async () => {
  const requests: ProviderRequest[] = [];
  for (const [name, input] of [
    ["clickhouse.databases.list", {}],
    ["clickhouse.tables.list", {}],
    ["clickhouse.columns.list", { table: "orders' OR true" }],
  ] as const)
    await invoke(name, input, result, (r) => requests.push(r));
  assert.equal(requests.length, 3);
  assert.ok(String(requests[0]!.body).includes("system.databases"));
  assert.ok(String(requests[1]!.body).includes("system.tables"));
  assert.ok(String(requests[2]!.body).includes("{table:String}"));
  assert.equal(
    new URL(requests[2]!.path, "https://unit.invalid").searchParams.get("param_table"),
    "orders' OR true",
  );
});
test("ClickHouse HTTP200 late exceptions never become success and malformed tails discard incomplete rows", async () => {
  const failed = await invoke(
    "clickhouse.query",
    { queryId },
    { ...result, exception: "private query text" },
    undefined,
    [["X-ClickHouse-Exception-Code", "159"]],
  );
  assert.equal((failed as { outcome: string }).outcome, "error");
  assert.equal((failed as { exceptionCode: number }).exceptionCode, 159);
  assert.ok(!JSON.stringify(failed).includes("private query"));
  await assert.rejects(
    invoke(
      "clickhouse.query",
      { queryId },
      `${JSON.stringify(result)}\nCode: 159. DB::Exception: private query`,
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(invoke("clickhouse.query", { queryId }, { ...result, rows: 2 }), {
    code: "provider-invalid-response",
  });
});
test("ClickHouse HTTP429 is one request with no retry or fallback", async () => {
  let calls = 0;
  const o = op("clickhouse.query");
  await assert.rejects(
    o.run({
      input: o.input.parse({ queryId }),
      options: o.options.parse({ ...options, query }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { status: 429, headers: [], body: Readable.from(["busy"]) };
        },
      },
    }),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
