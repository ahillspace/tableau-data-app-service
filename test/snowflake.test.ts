import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { snowflakeProvider } from "../src/extensions/snowflake/operations.ts";
import { destination } from "../src/router/router.ts";

const handle = "019c06a4-0000-df4f-0000-00100006589e";
const requestId = "00000000-0000-4000-8000-000000000001";
const options = {
  accountOrigin: "https://fixture-org.snowflakecomputing.com",
  tokenType: "PROGRAMMATIC_ACCESS_TOKEN",
};
const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/snowflake-pat.json", import.meta.url), "utf8"),
);
const validated = validateDefinition(
  {
    ...template.definition,
    id: "snowflake-fixture",
    apiHosts: [`${options.accountOrigin}/api/v2`],
  },
  { siteIds: new Set() },
);
assert.deepEqual(validated.errors, []);
const definition = { ...validated.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [snowflakeProvider] });
function operation(name: string) {
  const found = registry.resolve(
    `snowflake.sql.${name}`,
    { contractMajor: 1, enabled: true, options },
    definition,
  );
  assert.ok(found.ready);
  return found.installed.operation;
}
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
const resultSet = {
  statementHandle: handle,
  code: "090001",
  sqlState: "00000",
  resultSetMetaData: {
    numRows: 2,
    partitionInfo: [{ rowCount: 1 }, { rowCount: 1 }],
    rowType: [{ name: "N", type: "FIXED" }],
  },
  data: [["9007199254740993", null]],
};

test("Snowflake templates have reserved destination placeholders and native Bearer placement", () => {
  for (const kind of ["pat", "oauth-token"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/snowflake-${kind}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(t.definition.apiHosts, ["https://tenant.invalid/api/v2"]);
    assert.equal(t.definition.authentication.method, "static");
    const req = { target: "/statements", headers: [] as [string, string][] };
    placeCredential(req, t.definition.credentialPlacement, { accessToken: "synthetic-token" });
    assert.deepEqual(req.headers, [["authorization", "Bearer synthetic-token"]]);
  }
});

for (const [name, input, method, path, wire] of [
  [
    "submit",
    {
      requestId,
      statement: "select ?",
      bindings: { "1": { type: "FIXED", value: "9007199254740993" } },
    },
    "POST",
    "/statements",
    resultSet,
  ],
  ["status", { statementHandle: handle }, "GET", `/statements/${handle}`, resultSet],
  [
    "partition",
    { statementHandle: handle, partition: 1 },
    "GET",
    `/statements/${handle}`,
    { ...resultSet, resultSetMetaData: undefined },
  ],
  [
    "cancel",
    { statementHandle: handle, requestId },
    "POST",
    `/statements/${handle}/cancel`,
    { statementHandle: handle, code: "000604", sqlState: "57014" },
  ],
] as const) {
  test(`Snowflake ${name} sends one exact-account native request`, async () => {
    const op = operation(name);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse(input),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.host, `${options.accountOrigin}/api/v2`);
          assert.equal(req.method, method);
          assert.equal(req.path.split("?")[0], path);
          assert.equal(
            destination(definition, req.path, req.host).url.host,
            "fixture-org.snowflakecomputing.com",
          );
          assert.equal(
            req.headers?.find(([key]) => key === "X-Snowflake-Authorization-Token-Type")?.[1],
            "PROGRAMMATIC_ACCESS_TOKEN",
          );
          assert.equal(
            req.headers?.find(([key]) => key === "user-agent")?.[1],
            "tdas-snowflake/1.0",
          );
          assert.equal(
            req.headers?.some(([key]) => key.toLowerCase() === "authorization"),
            false,
          );
          const query = new URL(req.path, options.accountOrigin).searchParams;
          if (name === "submit") {
            assert.equal(query.get("requestId"), requestId);
            assert.equal(query.get("async"), "true");
            assert.equal(query.has("retry"), false);
            const body = JSON.parse(String(req.body));
            assert.deepEqual(body.parameters, { MULTI_STATEMENT_COUNT: "1" });
            assert.equal(body.statement, "select ?");
            assert.equal(body.bindings["1"].value, "9007199254740993");
          }
          if (name === "partition") assert.equal(query.get("partition"), "1");
          return response(wire);
        },
      },
    })) as { outcome: string; data?: unknown; statementHandle: string };
    assert.equal(calls, 1);
    assert.equal(result.statementHandle, handle);
    assert.equal(result.outcome, name === "cancel" ? "cancelled" : "complete");
    if (name !== "cancel") assert.deepEqual(result.data, resultSet.data);
  });
}

for (const [status, wire, expected] of [
  [202, { statementHandle: handle, code: "333334" }, "pending"],
  [
    422,
    { statementHandle: handle, code: "000904", sqlState: "42000", message: "sensitive SQL text" },
    "failed",
  ],
  [429, { statementHandle: handle, code: "333334" }, "pending"],
  [429, { code: "rate_limited", message: "sensitive" }, "rate-limited"],
  [408, { statementHandle: handle, code: "000630" }, "failed"],
] as const) {
  test(`Snowflake preserves HTTP ${status} and ${expected} identity`, async () => {
    const op = operation("submit");
    let calls = 0;
    const actual = (await op.run({
      input: op.input.parse({ requestId, statement: "select 1" }),
      options,
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { ...response(wire, status), headers: [["Retry-After", "13"]] };
        },
      },
    })) as Record<string, unknown>;
    assert.equal(actual.outcome, expected);
    assert.equal(actual.httpStatus, status);
    assert.equal(actual.requestId, requestId);
    if ("statementHandle" in wire) assert.equal(actual.statementHandle, handle);
    if (status === 202 || status === 429) assert.equal(actual.retryAfterSeconds, 13);
    assert.ok(!JSON.stringify(actual).includes("sensitive"));
    assert.equal(calls, 1);
  });
}

test("Snowflake pending submit and status preserve valid retry delays without polling", async (t) => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  for (const name of ["submit", "status"]) {
    const op = operation(name);
    for (const [hint, seconds] of [
      ["13", 13],
      ["0", 0],
      [" 5 ", 5],
      ["Sun, 13 Dec 2026 12:01:00 GMT", 60],
      [undefined, undefined],
      ["not a delay", undefined],
      ["-1", undefined],
      ["1.5", undefined],
      ["9007199254740992", undefined],
    ] as const) {
      let calls = 0;
      const actual = (await op.run({
        input: op.input.parse(
          name === "submit"
            ? { requestId, statement: "select 1" }
            : { requestId, statementHandle: handle },
        ),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              ...response(name === "submit" ? { statementHandle: handle } : {}, 202),
              headers: hint === undefined ? [] : [["rEtRy-AfTeR", hint] as [string, string]],
            };
          },
        },
      })) as Record<string, unknown>;
      assert.equal(actual.outcome, "pending");
      assert.equal(actual.httpStatus, 202);
      assert.equal(actual.statementHandle, handle);
      assert.equal(actual.requestId, requestId);
      assert.equal(actual.retryAfterSeconds, seconds);
      assert.equal("retryAfterSeconds" in actual, seconds !== undefined);
      assert.equal(calls, 1);
    }
  }
});

test("Snowflake uncertain submission preserves caller requestId without replay", async () => {
  const op = operation("submit");
  let calls = 0;
  const result = (await op.run({
    input: op.input.parse({ requestId, statement: "insert into t values (1)" }),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        calls++;
        throw new Error("sensitive transport failure");
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.requestId, requestId);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(result).includes("sensitive"));
});

test("Snowflake retry is an explicit same-request action, not an automatic response to pending", async () => {
  const op = operation("submit");
  const requests: ProviderRequest[] = [];
  const result = (await op.run({
    input: op.input.parse({ requestId, statement: "select 1", retry: true }),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        requests.push(req);
        return response({ statementHandle: handle }, 202);
      },
    },
  })) as Record<string, unknown>;
  assert.equal(requests.length, 1);
  const params = new URL(requests[0]!.path, options.accountOrigin).searchParams;
  assert.equal(params.get("retry"), "true");
  assert.equal(params.get("requestId"), requestId);
  assert.equal(result.outcome, "pending");
  assert.equal(result.httpStatus, 202);
  assert.equal(result.requestId, requestId);
  assert.equal(result.statementHandle, handle);
});

test("Snowflake body verification failure does not discard a confirmed handle", async () => {
  const op = operation("submit");
  const result = (await op.run({
    input: op.input.parse({ requestId, statement: "select 1" }),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({ statementHandle: handle, code: "unsafe code!", data: 42 });
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.statementHandle, handle);
  assert.equal(result.requestId, requestId);
  assert.equal(result.code, undefined);
});

test("Snowflake read errors retain requested handle and reject a mismatched returned identity", async () => {
  const op = operation("status");
  for (const wire of [{ statementHandle: requestId, data: [] }, "malformed"]) {
    const result = (await op.run({
      input: { statementHandle: handle },
      options,
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return typeof wire === "string"
            ? { status: 200, headers: [], body: Readable.from([wire]) }
            : response(wire);
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, "unknown");
    assert.equal(result.statementHandle, handle);
  }
});

test("Snowflake token type options and concrete saved account reject cross-account forwarding", () => {
  const op = operation("submit");
  for (const accountOrigin of [
    "https://evil.example",
    "https://*.snowflakecomputing.com",
    "http://account.snowflakecomputing.com",
    "https://user@account.snowflakecomputing.com",
    "https://account.snowflakecomputing.com/path",
    "https://account.snowflakecomputing.com?token=x",
  ]) {
    assert.equal(op.options.safeParse({ accountOrigin }).success, false);
  }
  assert.throws(() =>
    destination(definition, "/statements", "https://other-account.snowflakecomputing.com/api/v2"),
  );
  assert.equal(
    op.input.safeParse({
      requestId,
      statement: "select 1",
      host: "https://other-account.snowflakecomputing.com",
    }).success,
    false,
  );
  assert.equal(op.input.safeParse({ statement: "select 1" }).success, false);
  assert.equal(op.options.safeParse({ ...options, tokenType: "OAUTH" }).success, true);
});

test("Snowflake partition decodes gzip JSON with strings and NULL intact", async () => {
  const op = operation("partition");
  const result = (await op.run({
    input: { statementHandle: handle, partition: 1 },
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return {
          status: 200,
          headers: [["Content-Encoding", "gzip"]],
          body: Readable.from([gzipSync(JSON.stringify({ data: [["9007199254740993", null]] }))]),
        };
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "complete");
  assert.equal(result.statementHandle, handle);
  assert.deepEqual(result.data, [["9007199254740993", null]]);
});

test("Snowflake gzip decode bounds decompressed bytes and retains the requested handle", async () => {
  const op = operation("partition");
  const compressed = gzipSync(JSON.stringify({ data: [["x".repeat(8 * 1024 * 1024)]] }));
  const result = (await op.run({
    input: { statementHandle: handle, partition: 1 },
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return {
          status: 200,
          headers: [["content-encoding", "gzip"]],
          body: Readable.from([compressed]),
        };
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.httpStatus, 200);
  assert.equal(result.statementHandle, handle);
  assert.equal(result.data, undefined);
});
