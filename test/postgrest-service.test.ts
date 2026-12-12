import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { postgrestProvider } from "../src/extensions/postgrest/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

async function fixture(t: TestContext) {
  const f = await intakeFixture(false, [postgrestProvider]);
  t.after(() => f.close());
  const config = {
    apiBase: "https://postgrest.invalid/rest/v1",
    tables: [{ schema: "public", table: "sales", columns: ["id", "amount", "details"] }],
  };
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "rest",
      displayName: "PostgREST",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-token" },
      apiHosts: [config.apiBase],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        ["list", "count"].map((name) => [
          `postgrest.rows.${name}`,
          { enabled: true, contractMajor: 1, options: config },
        ]),
      ),
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const call = (name: string, filters: string) =>
    fetch(`${f.origin}/v1/capabilities/rest/postgrest.rows.${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
      },
      body: `{"input":{"schema":"public","table":"sales","filters":${filters}${name === "list" ? ',"columns":["id","amount","details"],"order":[{"column":"id"}]' : ""}}}`,
    });
  return { ...f, callRaw: call };
}

test("PostgREST HTTP list and count reject unsafe numeric filters without sending rounded predicates", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "postgrest.invalid") return original(url, init);
    calls++;
    assert.deepEqual(url.searchParams.getAll("id"), [
      "eq.9007199254740991",
      "gt.1.5",
      'in.(2,false,"9007199254740993")',
    ]);
    return { status: 200, headers: [], body: Readable.from(init.method === "HEAD" ? [] : ["[]"]) };
  });
  for (const [index, name] of ["list", "count"].entries()) {
    for (const operator of ["eq", "neq", "gt", "gte", "lt", "lte", "in"]) {
      for (const literal of ["9007199254740993", "-9007199254740993", "1e30"]) {
        const result = await f.callRaw(
          name,
          `[{"column":"id","operator":"${operator}","value":${operator === "in" ? `[1,${literal}]` : literal}}]`,
        );
        assert.equal(result.status, 400, await result.clone().text());
        assert.equal(calls, index);
      }
    }
    const valid = await f.callRaw(
      name,
      '[{"column":"id","operator":"eq","value":9007199254740991},{"column":"id","operator":"gt","value":1.5},{"column":"id","operator":"in","value":[2,false,"9007199254740993"]}]',
    );
    assert.equal(valid.status, 200, await valid.clone().text());
  }
  assert.equal(calls, 2);
});

test("PostgREST HTTP row projection preserves distinct large integers and nested JSON data", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const original = f.h.outbound.request.bind(f.h.outbound);
  let calls = 0;
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "postgrest.invalid") return original(url, init);
    calls++;
    return {
      status: 200,
      headers: [["content-range", "0-1/2"]] as [string, string][],
      body: Readable.from([
        '[{"id":9007199254740992,"amount":1.25,"details":{"keys":[9007199254740993,-9007199254740993],"safe":9007199254740991,"flag":true,"empty":null},"private":"omit"},{"id":9007199254740993,"amount":42,"details":{"exponent":1e30,"text":"9007199254740993"}}]',
      ]),
    };
  });
  const result = await f.callRaw("list", "[]");
  assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual((await result.json()).result.rows, [
    {
      id: "9007199254740992",
      amount: 1.25,
      details: {
        keys: ["9007199254740993", "-9007199254740993"],
        safe: 9007199254740991,
        flag: true,
        empty: null,
      },
    },
    { id: "9007199254740993", amount: 42, details: { exponent: "1e30", text: "9007199254740993" } },
  ]);
  assert.equal(calls, 1);
});
