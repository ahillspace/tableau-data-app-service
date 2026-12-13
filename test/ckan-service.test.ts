import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { ckanProvider } from "../src/extensions/ckan/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

async function fixture(t: TestContext) {
  const f = await intakeFixture(false, [ckanProvider]);
  t.after(() => f.close());
  const name = "ckan.datastore.search";
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "catalog",
      displayName: "Catalog",
      ownership: "shared",
      authentication: { method: "none" },
      credentialPlacement: { kind: "bearer" },
      apiHosts: ["https://ckan.invalid"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: {
        [name]: {
          enabled: true,
          contractMajor: 1,
          options: { catalogOrigin: "https://ckan.invalid" },
        },
      },
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const call = (filters: string) =>
    fetch(`${f.origin}/v1/capabilities/catalog/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
      },
      body: `{"input":{"resourceId":"r","fields":["_id","value"],"filters":${filters}}}`,
    });
  return { ...f, callRaw: call };
}

test("CKAN HTTP rejects rounded numeric equality filters and transmits exact text IDs", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const sent: string[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "ckan.invalid") return original(url, init);
    sent.push(url.searchParams.get("filters")!);
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        '{"success":true,"result":{"resource_id":"r","fields":[],"records":[],"total":0}}',
      ]),
    };
  });
  for (const literal of ["9007199254740993", "-9007199254740993", "1e30"]) {
    const invalid = await f.callRaw(`{"_id":${literal}}`);
    assert.equal(invalid.status, 400, await invalid.clone().text());
    assert.deepEqual(sent, []);
  }
  const filters =
    '{"_id":"9007199254740993","value":1.25,"safe":9007199254740991,"active":false,"missing":null}';
  const valid = await f.callRaw(filters);
  assert.equal(valid.status, 200, await valid.clone().text());
  assert.deepEqual(sent, [filters]);
});

test("CKAN HTTP keeps distinct DataStore integers including structured record values", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const original = f.h.outbound.request.bind(f.h.outbound);
  let calls = 0;
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "ckan.invalid") return original(url, init);
    calls++;
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        '{"success":true,"result":{"resource_id":"r","fields":[{"id":"_id","type":"int8"}],"records":[{"_id":9007199254740992,"value":{"nested":[9007199254740993,-9007199254740993],"fraction":1.25,"safe":42,"flag":true,"empty":null}},{"_id":9007199254740993,"value":"text"}],"total":2}}',
      ]),
    };
  });
  const result = await f.callRaw("{}");
  assert.equal(result.status, 200, await result.clone().text());
  const body = (await result.json()).result;
  assert.deepEqual(body.records, [
    {
      _id: "9007199254740992",
      value: {
        nested: ["9007199254740993", "-9007199254740993"],
        fraction: 1.25,
        safe: 42,
        flag: true,
        empty: null,
      },
    },
    { _id: "9007199254740993", value: "text" },
  ]);
  assert.equal(body.total, 2);
  assert.equal(calls, 1);
});

test("CKAN DataStore preserves numeric metadata types for validation", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const original = f.h.outbound.request.bind(f.h.outbound);
  let body = "";
  let calls = 0;
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "ckan.invalid") return original(url, init);
    calls++;
    return { status: 200, headers: [], body: Readable.from([body]) };
  });
  for (const result of [
    '{"resource_id":9007199254740993,"fields":[],"records":[]}',
    '{"resource_id":"r","fields":[{"id":9007199254740993,"type":"int8"}],"records":[]}',
    '{"resource_id":"r","fields":[{"id":"_id","type":9007199254740993}],"records":[]}',
    '{"resource_id":"r","fields":[],"records":[],"total":9007199254740993}',
    '{"resource_id":"r","fields":[],"records":[],"total_was_estimated":9007199254740993}',
  ]) {
    body = `{"success":true,"result":${result}}`;
    const invalid = await f.callRaw("{}");
    assert.equal(invalid.status, 502, await invalid.clone().text());
    assert.equal((await invalid.json()).error.code, "provider-invalid-response");
  }
  body =
    '{"success":true,"result":{"resource_id":"9007199254740993","fields":[{"id":"9007199254740993","type":"9007199254740993"}],"records":[{"_id":9007199254740993}],"total":1,"total_was_estimated":false}}';
  const valid = await f.callRaw("{}");
  assert.equal(valid.status, 200, await valid.clone().text());
  assert.deepEqual((await valid.json()).result, {
    resource_id: "9007199254740993",
    fields: [{ id: "9007199254740993", type: "9007199254740993" }],
    records: [{ _id: "9007199254740993" }],
    total: 1,
    total_was_estimated: false,
  });
  assert.equal(calls, 6);
});

test("CKAN HTTP walks capped DataStore pages without trusting short pages or estimates", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const offsets: number[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  let exact = false;
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "ckan.invalid") return original(url, init);
    const offset = Number(url.searchParams.get("offset"));
    offsets.push(offset);
    assert.equal(url.searchParams.get("limit"), "1000");
    assert.equal(url.searchParams.get("sort"), "_id asc");
    const records = Array.from({ length: Math.max(0, Math.min(100, 250 - offset)) }, (_, n) => ({
      _id: offset + n + 1,
    }));
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        JSON.stringify({
          success: true,
          result: {
            resource_id: "r",
            fields: [],
            records,
            limit: 100,
            total: exact ? 250 : 200,
            total_was_estimated: !exact,
          },
        }),
      ]),
    };
  });
  const read = (offset: number) =>
    f.call("/v1/capabilities/catalog/ckan.datastore.search", {
      bearer: f.app.bearer,
      body: { input: { resourceId: "r", fields: ["_id"], limit: 1000, offset } },
    });
  for (exact of [false, true]) {
    offsets.length = 0;
    let offset = 0;
    const ids: number[] = [];
    while (true) {
      const response = await read(offset);
      assert.equal(response.status, 200, await response.clone().text());
      const page = (await response.json()).result;
      assert.equal(page.limit, 100);
      ids.push(...page.records.map((record: { _id: number }) => record._id));
      offset += page.records.length;
      if (page.records.length === 0 || (page.total_was_estimated === false && offset >= page.total))
        break;
      assert.ok(offset <= 100000, "DataStore scan exceeded its supported offset");
    }
    assert.deepEqual(offsets, exact ? [0, 100, 200] : [0, 100, 200, 250]);
    assert.deepEqual(
      ids,
      Array.from({ length: 250 }, (_, n) => n + 1),
    );
  }
  const boundary = await read(100000);
  assert.equal(boundary.status, 200, await boundary.clone().text());
  assert.deepEqual((await boundary.json()).result.records, []);
  const calls = offsets.length;
  const beyond = await read(100001);
  assert.equal(beyond.status, 400, await beyond.clone().text());
  assert.equal((await beyond.json()).error.code, "invalid-request");
  assert.equal(offsets.length, calls);
});
