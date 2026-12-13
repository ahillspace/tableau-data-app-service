import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { socrataProvider } from "../src/extensions/socrata/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const options = { catalogOrigin: "https://soda.demo.socrata.com", datasetId: "4tka-6guv" };
async function call(index: number, input: unknown, body: unknown, status = 200) {
  const o = socrataProvider.operations[index]!;
  let request: unknown;
  const output = await o.run({
    input: o.input.parse(input),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return {
    output,
    request: request as { path: string; method: string; host: string; body: string },
  };
}
test("Socrata typed SODA3 grouping, literal quoting and bounded page wire", async () => {
  new Extensions({ providerPackages: [socrataProvider] });
  const { output, request } = await call(
    1,
    {
      fields: ["region"],
      equals: { source: "O'Brien" },
      countBy: true,
      pageSize: 2,
      pageNumber: 3,
    },
    [{ region: "x", row_count: "4" }],
  );
  assert.equal(request.path, "/api/v3/views/4tka-6guv/query.json");
  assert.equal(request.method, "POST");
  assert.equal(request.host, options.catalogOrigin);
  assert.deepEqual(JSON.parse(request.body), {
    query:
      "SELECT region, count(*) AS row_count WHERE source = 'O''Brien' GROUP BY region ORDER BY region",
    page: { pageSize: 2, pageNumber: 3 },
    includeSynthetic: false,
  });
  assert.deepEqual(output, {
    rows: [{ region: "x", row_count: "4" }],
    pageNumber: 3,
    limitReached: false,
  });
});
test("Socrata metadata strips attachments and checks pinned dataset identity", async () => {
  const { output } = await call(
    0,
    {},
    {
      id: options.datasetId,
      name: "Demo",
      columns: [],
      metadata: { attachments: [{ url: "https://external.test" }] },
    },
  );
  assert.deepEqual(output, { id: options.datasetId, name: "Demo", columns: [] });
  await assert.rejects(call(0, {}, { id: "wrong", name: "Demo", columns: [] }), {
    code: "provider-invalid-response",
  });
});
test("Socrata rejects raw expressions, oversized and malformed rows and HTTP failures", async () => {
  assert.throws(() => socrataProvider.operations[1]!.input.parse({ fields: ["count(*)"] }));
  await assert.rejects(call(1, { fields: ["region"], pageSize: 1 }, [{}, {}]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { fields: ["region"] }, { error: true }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { fields: ["region"] }, {}, 429), { code: "provider-rate-limited" });
});

test("socrata template validates its exact public origin and credential contract", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/socrata.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts.length, 1);
  assert.equal(t.definition.authentication.method, "static");
});

test("Socrata refuses unsafe integer equalities and preserves supported literal and result values", async () => {
  const operation = socrataProvider.operations[1]!;
  for (const value of [Number("9007199254740993"), -Number("9007199254740993")])
    assert.equal(
      operation.input.safeParse({ fields: ["record_id"], equals: { record_id: value } }).success,
      false,
    );
  for (const countBy of [false, true]) {
    for (const value of [1.25, Number.MAX_SAFE_INTEGER, "9007199254740993", false]) {
      const rows = [
        {
          record_id: "9007199254740993",
          amount: "1.25",
          ...(countBy ? { row_count: "9007199254740993" } : {}),
        },
      ];
      const { request, output } = await call(
        1,
        { fields: ["record_id"], equals: { record_id: value }, countBy },
        rows,
      );
      const literal = typeof value === "string" ? `'${value}'` : String(value);
      assert.equal(
        JSON.parse(request.body).query,
        `SELECT record_id${countBy ? ", count(*) AS row_count" : ""} WHERE record_id = ${literal}${countBy ? " GROUP BY record_id" : ""} ORDER BY record_id`,
      );
      assert.deepEqual(operation.output.parse(output), {
        rows,
        pageNumber: 1,
        limitReached: false,
      });
    }
  }
});

test("Socrata HTTP rejects unsafe integer filters for ordinary and grouped rows before sending", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [socrataProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "socrata",
      displayName: "Socrata fixture",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "header", name: "X-App-Token" },
      credential: { kind: "token", value: "synthetic-socrata" },
      apiHosts: [options.catalogOrigin],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { "socrata.rows.query": { enabled: true, contractMajor: 1, options } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: { query: string }[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "soda.demo.socrata.com") return original(url, init);
    sent.push(JSON.parse(String(init.body)));
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        '[{"record_id":"9007199254740993","row_count":"9007199254740993","amount":"1.25"}]',
      ]),
    };
  });
  for (const countBy of [false, true]) {
    for (const literal of [
      "9007199254740993",
      "-9007199254740993",
      "9007199254740993.0",
      "9.007199254740993e15",
    ]) {
      const response = await fetch(`${f.origin}/v1/capabilities/socrata/socrata.rows.query`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
        },
        body: `{"input":{"fields":["record_id"],"equals":{"record_id":${literal}},"countBy":${countBy}}}`,
      });
      assert.equal(
        response.status,
        400,
        JSON.stringify({ response: await response.clone().text(), query: sent.at(-1)?.query }),
      );
      assert.equal((await response.json()).error.code, "invalid-request");
      assert.equal(sent.length, 0);
    }
  }
  for (const countBy of [false, true]) {
    for (const value of [1.25, Number.MAX_SAFE_INTEGER, "9007199254740993", false]) {
      const response = await f.call("/v1/capabilities/socrata/socrata.rows.query", {
        bearer: f.app.bearer,
        body: { input: { fields: ["record_id"], equals: { record_id: value }, countBy } },
      });
      assert.equal(response.status, 200, await response.clone().text());
      const literal = typeof value === "string" ? `'${value}'` : String(value);
      assert.equal(
        sent.at(-1)!.query,
        `SELECT record_id${countBy ? ", count(*) AS row_count" : ""} WHERE record_id = ${literal}${countBy ? " GROUP BY record_id" : ""} ORDER BY record_id`,
      );
      assert.deepEqual((await response.json()).result.rows, [
        { record_id: "9007199254740993", row_count: "9007199254740993", amount: "1.25" },
      ]);
    }
  }
});

test("Socrata HTTP reserves row_count only for grouped output fields", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [socrataProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "socrata",
      displayName: "Socrata fixture",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "header", name: "X-App-Token" },
      credential: { kind: "token", value: "synthetic-socrata" },
      apiHosts: [options.catalogOrigin],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { "socrata.rows.query": { enabled: true, contractMajor: 1, options } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: { query: string }[] = [];
  let rows: unknown[] = [{ row_count: "5" }];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "soda.demo.socrata.com") return original(url, init);
    sent.push(JSON.parse(String(init.body)));
    return { status: 200, headers: [], body: Readable.from([JSON.stringify(rows)]) };
  });
  const query = (input: unknown) =>
    f.call("/v1/capabilities/socrata/socrata.rows.query", {
      bearer: f.app.bearer,
      body: { input },
    });
  for (const fields of [["row_count"], ["region", "row_count"], ["row_count", "region"]]) {
    const response = await query({ fields, countBy: true });
    assert.equal(response.status, 400, await response.clone().text());
    assert.equal((await response.json()).error.code, "invalid-request");
    assert.equal(sent.length, 0);
  }
  for (const control of [
    {
      input: { fields: ["row_count"] },
      rows: [{ row_count: "5" }],
      query: "SELECT row_count ORDER BY row_count",
    },
    {
      input: { fields: ["region"], countBy: true, equals: { row_count: 5 } },
      rows: [{ region: "West", row_count: "2" }],
      query:
        "SELECT region, count(*) AS row_count WHERE row_count = 5 GROUP BY region ORDER BY region",
    },
    {
      input: { fields: ["region"], countBy: true },
      rows: [{ region: "West", row_count: "2" }],
      query: "SELECT region, count(*) AS row_count GROUP BY region ORDER BY region",
    },
  ]) {
    rows = control.rows;
    const response = await query(control.input);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).result, { rows, pageNumber: 1, limitReached: false });
    assert.equal(sent.at(-1)!.query, control.query);
  }
  assert.equal(sent.length, 3);
});
