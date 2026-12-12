import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { z } from "zod";
import { elasticsearchProvider } from "../src/extensions/elasticsearch/operations.ts";
import { opensearchProvider } from "../src/extensions/opensearch/operations.ts";
import { defineOperation } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

async function fixture(t: TestContext) {
  const f = await intakeFixture(false, [
    elasticsearchProvider,
    opensearchProvider,
    {
      id: "fixture",
      version: "1.0.0",
      apiMajor: 1,
      operations: [
        defineOperation({
          name: "fixture.scalar",
          contractMajor: 1,
          description: "Send one numeric scalar with the integer precision policy.",
          exactInputIntegers: true,
          options: z.strictObject({}),
          input: z.number(),
          output: z.number(),
          example: 1,
          async run({ input, upstream }) {
            const response = await upstream.request({
              method: "POST",
              path: "/scalar",
              body: JSON.stringify(input),
            });
            await response.body.toArray();
            return input;
          },
        }),
        defineOperation({
          name: "fixture.echo",
          contractMajor: 1,
          description: "Echo an ordinary JSON number without an integer precision policy.",
          options: z.strictObject({}),
          input: z.strictObject({ value: z.number() }),
          output: z.number(),
          example: { value: 1 },
          async run({ input }) {
            return input.value;
          },
        }),
      ],
    },
  ]);
  t.after(() => f.close());
  for (const namespace of ["elasticsearch", "opensearch"]) {
    const created = await f.call("/v1/admin/definitions", {
      body: {
        id: namespace,
        displayName: namespace,
        ownership: "shared",
        authentication: { method: "static" },
        credentialPlacement: { kind: "basic" },
        credential: { kind: "basic", username: "synthetic", password: "synthetic" },
        apiHosts: ["https://search.invalid"],
        audience: [f.siteId],
        scopes: [],
        enabled: true,
        operations: {
          "fixture.echo": { enabled: true, contractMajor: 1, options: {} },
          "fixture.scalar": { enabled: true, contractMajor: 1, options: {} },
          ...Object.fromEntries(
            ["search", "aggregations.query"].map((name) => [
              `${namespace}.${name}`,
              {
                enabled: true,
                contractMajor: 1,
                options: { clusterOrigin: "https://search.invalid", index: "sales" },
              },
            ]),
          ),
        },
      },
    });
    assert.equal(created.status, 201, await created.clone().text());
  }
  const sent: string[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "search.invalid") return original(url, init);
    sent.push(String(init.body));
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        '{"took":1,"timed_out":false,"_shards":{"total":1,"successful":1,"failed":0},"hits":{"hits":[]},"aggregations":{"total":{"value":0}}}',
      ]),
    };
  });
  const callBody = (namespace: string, name: string, body: string) =>
    fetch(`${f.origin}/v1/capabilities/${namespace}/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
      },
      body,
    });
  const call = (namespace: string, name: string, filters: string, extra = "") =>
    callBody(
      namespace,
      `${namespace}.${name}`,
      `{"input":{"filters":${filters}${name === "aggregations.query" ? ',"metrics":[{"name":"total","kind":"sum","field":"amount"}]' : ""}}${extra}}`,
    );
  return { ...f, sent, callRaw: call, callBody };
}

test("search HTTP refuses lossy integer filter literals before sending a query", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const name of ["search", "aggregations.query"]) {
      for (const literal of [
        "9007199254740993",
        "-9007199254740993",
        "9007199254740993.0",
        "90071992547409930e-1",
        "9.007199254740993e15",
        "900719925474099300.00e-2",
      ]) {
        for (const filter of [
          `{"kind":"term","field":"id","value":${literal}}`,
          `{"kind":"terms","field":"id","values":[9007199254740992,${literal}]}`,
          ...["gt", "gte", "lt", "lte"].map(
            (bound) => `{"kind":"range","field":"id","${bound}":${literal}}`,
          ),
        ]) {
          const response = await f.callRaw(namespace, name, `[${filter}]`);
          assert.equal(response.status, 400, await response.clone().text());
          assert.equal((await response.json()).error.code, "invalid-request");
          assert.equal(f.sent.length, 0);
        }
      }
    }
  }
});

test("search HTTP retains exact integers, ordinary scalar filters and unrelated body values", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const filters = [
    '{"kind":"term","field":"status","value":"paid"}',
    '{"kind":"term","field":"active","value":false}',
    '{"kind":"term","field":"missing","value":null}',
    '{"kind":"term","field":"id","value":"9007199254740993"}',
    '{"kind":"terms","field":"id","values":[9007199254740991,9007199254740992.0,9.007199254740994e15,-9007199254740992]}',
    '{"kind":"range","field":"amount","gt":1.25,"lte":42}',
    '{"kind":"term","field":"large","value":1e30}',
    '{"kind":"exists","field":"id"}',
  ];
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const name of ["search", "aggregations.query"]) {
      const response = await f.callRaw(
        namespace,
        name,
        `[${filters.join(",")}]`,
        ',"unrelated":9007199254740993',
      );
      assert.equal(response.status, 200, await response.clone().text());
      const request = JSON.parse(f.sent.at(-1)!);
      assert.deepEqual(request.query.bool.filter, [
        { term: { status: "paid" } },
        { term: { active: false } },
        { term: { missing: null } },
        { term: { id: "9007199254740993" } },
        {
          terms: { id: [9007199254740991, 9007199254740992, 9007199254740994, -9007199254740992] },
        },
        { range: { amount: { gt: 1.25, lte: 42 } } },
        { term: { large: 1e30 } },
        { exists: { field: "id" } },
      ]);
    }
  }
  assert.equal(f.sent.length, 4);
});

test("capability HTTP retains ordinary number semantics and JSON transport errors", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const ordinary = await f.callBody(
    "elasticsearch",
    "fixture.echo",
    '{"input":{"value":9007199254740993}}',
  );
  assert.equal(ordinary.status, 200, await ordinary.clone().text());
  assert.deepEqual(await ordinary.json(), { result: 9007199254740992 });
  for (const json of ["", "{", "[]", "42"]) {
    const invalid = await f.callBody("opensearch", "opensearch.search", json);
    assert.equal(invalid.status, 400, await invalid.clone().text());
    assert.equal((await invalid.json()).error.code, "invalid-request");
    assert.equal(invalid.headers.get("tableau-service-error"), "1");
  }
  const bom = await f.callBody("opensearch", "opensearch.search", '\uFEFF{"input":{}}');
  assert.equal(bom.status, 200, await bom.clone().text());
  const invalidBom = await f.callBody(
    "opensearch",
    "opensearch.search",
    '\uFEFF{"input":{"filters":[{"kind":"term","field":"id","value":9007199254740993}]}}',
  );
  assert.equal(invalidBom.status, 400, await invalidBom.clone().text());
  assert.equal(f.sent.length, 1);
});

test("opted-in HTTP operations validate scalar input integers at the input property", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  for (const literal of [
    "9007199254740993",
    "-9007199254740993",
    "9007199254740993.0",
    "-9.007199254740993e15",
  ]) {
    const response = await f.callBody("elasticsearch", "fixture.scalar", `{"input":${literal}}`);
    assert.equal(response.status, 400, await response.clone().text());
    assert.deepEqual((await response.json()).error.fields, [
      { path: "input", rule: "integer:lossless" },
    ]);
    assert.deepEqual(f.sent, []);
  }
  for (const literal of [
    "9007199254740992",
    "-9007199254740992",
    "9007199254740992.0",
    "9.007199254740992e15",
    "1e30",
    "1.25",
    "42",
    "0",
  ]) {
    const response = await f.callBody(
      "elasticsearch",
      "fixture.scalar",
      `{"input":${literal},"unrelated":9007199254740993}`,
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { result: Number(literal) });
    assert.equal(f.sent.at(-1), JSON.stringify(Number(literal)));
  }
  assert.equal(f.sent.length, 8);
});
