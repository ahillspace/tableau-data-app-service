import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { z } from "zod";
import { elasticsearchProvider } from "../src/extensions/elasticsearch/operations.ts";
import { opensearchProvider } from "../src/extensions/opensearch/operations.ts";
import { defineOperation } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

async function fixture(
  t: TestContext,
  aggregations: Record<string, unknown> = { total: { value: 0 } },
  response?: Record<string, unknown>,
) {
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
            ["search", "aggregations.query", "fields.capabilities"].map((name) => [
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
        JSON.stringify(
          response ?? {
            took: 1,
            timed_out: false,
            _shards: { total: 1, successful: 1, failed: 0 },
            hits: { hits: [] },
            aggregations,
          },
        ),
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

test("search HTTP rejects multiple bounds on the same range side before sending", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const name of ["search", "aggregations.query"]) {
      for (const bounds of [
        {},
        { gt: 10, gte: 1 },
        { gt: 1, gte: 10 },
        { gt: 0, gte: 0 },
        { lt: 1, lte: 10 },
        { lt: 10, lte: 1 },
        { lt: 0, lte: 0 },
        { gt: "now-1d/d", gte: "now-7d/d", lt: "now", lte: "now/d" },
      ]) {
        const response = await f.callBody(
          namespace,
          `${namespace}.${name}`,
          JSON.stringify({
            input: {
              filters: [{ kind: "range", field: "amount", ...bounds }],
              ...(name === "aggregations.query"
                ? {
                    metrics: [{ name: "total", kind: "sum", field: "amount" }],
                    bucket: { kind: "terms", field: "category.keyword" },
                  }
                : {}),
            },
          }),
        );
        assert.equal(response.status, 400, await response.clone().text());
        assert.equal((await response.json()).error.code, "invalid-request");
        assert.deepEqual(f.sent, []);
      }
    }
  }
});

test("search HTTP preserves valid range bounds and separate conjunctive ranges", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t, { buckets: { buckets: [] } });
  const bounds = [
    { gt: 0 },
    { gte: 0 },
    { lt: 0 },
    { lte: 0 },
    { gt: 1.25, lt: 42 },
    { gt: 1.25, lte: 42 },
    { gte: 1.25, lt: 42 },
    { gte: 1.25, lte: 42 },
    { gte: "now-1d/d", lt: "now/d" },
  ];
  const filters = bounds.map((bounds) => ({ kind: "range", field: "amount", ...bounds }));
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const name of ["search", "aggregations.query"]) {
      const response = await f.callBody(
        namespace,
        `${namespace}.${name}`,
        JSON.stringify({
          input: {
            filters,
            ...(name === "aggregations.query"
              ? {
                  metrics: [{ name: "total", kind: "sum", field: "amount" }],
                  bucket: { kind: "terms", field: "category.keyword" },
                }
              : {}),
          },
        }),
      );
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(
        JSON.parse(f.sent.at(-1)!).query.bool.filter,
        bounds.map((bounds) => ({ range: { amount: bounds } })),
      );
    }
  }
  assert.equal(f.sent.length, 4);
});

test("search HTTP retains exact integers, ordinary scalar filters and unrelated body values", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const filters = [
    '{"kind":"term","field":"status","value":"paid"}',
    '{"kind":"term","field":"active","value":false}',
    '{"kind":"term","field":"count","value":0}',
    '{"kind":"terms","field":"status","values":[false,0,"paid"]}',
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
        { term: { count: 0 } },
        { terms: { status: [false, 0, "paid"] } },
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

test("grouped report HTTP rejects metric names that replace native bucket fields before sending", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t, {
    buckets: {
      buckets: [{ key: { value: 12 }, doc_count: 10 }],
    },
  });
  const bucketKinds = [
    {
      bucket: { kind: "terms", field: "category.keyword" },
      names: ["key", "key_as_string", "doc_count", "doc_count_error_upper_bound"],
    },
    {
      bucket: {
        kind: "date_histogram",
        field: "time",
        calendarInterval: "day",
        start: "2026-01-01T00:00:00Z",
        end: "2026-01-02T00:00:00Z",
      },
      names: ["key", "key_as_string", "doc_count"],
    },
  ];
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const { bucket, names } of bucketKinds) {
      for (const name of names) {
        const response = await f.callBody(
          namespace,
          `${namespace}.aggregations.query`,
          JSON.stringify({
            input: { metrics: [{ name, kind: "sum", field: "amount" }], bucket },
          }),
        );
        assert.equal(response.status, 400, await response.clone().text());
        assert.equal((await response.json()).error.code, "invalid-request");
        assert.deepEqual(f.sent, []);
      }
    }
  }
});

test("ungrouped report HTTP retains native bucket field names as metric names", {
  timeout: 25000,
}, async (t) => {
  const names = ["key", "key_as_string", "doc_count", "doc_count_error_upper_bound"];
  const aggregations = Object.fromEntries(names.map((name) => [name, { value: 12 }]));
  const f = await fixture(t, aggregations);
  for (const namespace of ["elasticsearch", "opensearch"]) {
    const response = await f.callBody(
      namespace,
      `${namespace}.aggregations.query`,
      JSON.stringify({
        input: { metrics: names.map((name) => ({ name, kind: "sum", field: "amount" })) },
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).result.result.aggregations, aggregations);
    assert.deepEqual(
      JSON.parse(f.sent.at(-1)!).aggs,
      Object.fromEntries(names.map((name) => [name, { sum: { field: "amount" } }])),
    );
  }
  assert.equal(f.sent.length, 2);
});

test("grouped report HTTP preserves distinct metrics and native bucket metadata", async (t) => {
  for (const kind of ["terms", "date_histogram"] as const) {
    await t.test(kind, { timeout: 25000 }, async (t) => {
      const name = kind === "terms" ? "sum_other_doc_count" : "doc_count_error_upper_bound";
      const bucket =
        kind === "terms"
          ? { kind, field: "category.keyword" }
          : {
              kind,
              field: "time",
              calendarInterval: "day",
              start: "2026-01-01T00:00:00Z",
              end: "2026-01-02T00:00:00Z",
            };
      const aggregations = {
        buckets: {
          ...(kind === "terms" ? { doc_count_error_upper_bound: 0, sum_other_doc_count: 4 } : {}),
          buckets: [
            {
              key: kind === "terms" ? "book" : 1767225600000,
              key_as_string: kind === "terms" ? "book" : "2026-01-01T00:00:00.000Z",
              doc_count: 10,
              ...(kind === "terms" ? { doc_count_error_upper_bound: 0 } : {}),
              total: { value: 12 },
              [name]: { value: 12 },
            },
          ],
        },
      };
      const f = await fixture(t, aggregations);
      for (const namespace of ["elasticsearch", "opensearch"]) {
        const response = await f.callBody(
          namespace,
          `${namespace}.aggregations.query`,
          JSON.stringify({
            input: {
              metrics: ["total", name].map((name) => ({ name, kind: "sum", field: "amount" })),
              bucket,
            },
          }),
        );
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual((await response.json()).result.result.aggregations, aggregations);
        assert.deepEqual(JSON.parse(f.sent.at(-1)!).aggs.buckets.aggs, {
          total: { sum: { field: "amount" } },
          [name]: { sum: { field: "amount" } },
        });
      }
      assert.equal(f.sent.length, 2);
    });
  }
});

test("OpenSearch HTTP preserves partial shard coverage through the output contract", {
  timeout: 25000,
}, async (t) => {
  const response = {
    took: 1,
    timed_out: false,
    _shards: { total: 2, successful: 1, skipped: 0, failed: 0 },
    hits: { total: { value: 4, relation: "eq" }, hits: [] },
    aggregations: { total: { value: 42 } },
  };
  const f = await fixture(t, undefined, response);
  for (const name of ["search", "aggregations.query"]) {
    for (const [successful, skipped, outcome] of [
      [1, 0, "partial"],
      [2, 1, "success"],
      [2, 2, "success"],
    ] as const) {
      response._shards.successful = successful;
      response._shards.skipped = skipped;
      const result = await f.callRaw("opensearch", name, "[]");
      assert.equal(result.status, 200, await result.clone().text());
      const body = (await result.json()).result;
      assert.equal(body.outcome, outcome);
      assert.deepEqual(body.result._shards, response._shards);
      assert.deepEqual(body.result.hits.total, response.hits.total);
      assert.deepEqual(body.result.aggregations, response.aggregations);
    }
  }
  assert.equal(f.sent.length, 6);
});

test("Elasticsearch field capabilities HTTP preserves index failures in the public result", {
  timeout: 25000,
}, async (t) => {
  const response = {
    indices: ["sales-available"],
    fields: { amount: { double: { type: "double", searchable: true, aggregatable: true } } },
    failed_indices: 1,
    failures: [
      {
        indices: ["sales-unavailable"],
        failure: {
          error: { type: "no_shard_available_action_exception", reason: "private diagnostic" },
        },
      },
    ],
  };
  const f = await fixture(t, undefined, response);
  const result = await f.callBody(
    "elasticsearch",
    "elasticsearch.fields.capabilities",
    JSON.stringify({ input: { fields: ["amount"] } }),
  );
  assert.equal(result.status, 200, await result.clone().text());
  const body = (await result.json()).result;
  assert.equal(body.outcome, "partial");
  assert.equal(body.httpStatus, 200);
  assert.equal(body.result.failed_indices, 1);
  assert.deepEqual(body.result.fields, response.fields);
  assert.deepEqual(body.result.indices, response.indices);
  assert.deepEqual(body.result.failures, [
    {
      indices: ["sales-unavailable"],
      failure: { error: { type: "no_shard_available_action_exception" } },
    },
  ]);
  assert.equal(JSON.stringify(body).includes("private"), false);
  assert.equal(f.sent.length, 1);
});

test("search HTTP rejects null terms before sending and advertises non-null values", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  const discovery = await f.call("/v1/discovery", { bearer: f.app.bearer });
  assert.equal(discovery.status, 200, await discovery.clone().text());
  const view = await discovery.json();
  for (const namespace of ["elasticsearch", "opensearch"]) {
    for (const name of ["search", "aggregations.query"]) {
      for (const filter of [
        { kind: "term", field: "missing", value: null },
        { kind: "terms", field: "missing", values: [null] },
        { kind: "terms", field: "missing", values: [false, 0, "paid", null] },
      ]) {
        const response = await f.callRaw(namespace, name, JSON.stringify([filter]));
        assert.equal(response.status, 400, await response.clone().text());
        assert.equal((await response.json()).error.code, "invalid-request");
        assert.deepEqual(f.sent, []);
      }
      const provider = view.providers.find((provider: { id: string }) => provider.id === namespace);
      const operation = provider.operations.find(
        (operation: { name: string }) => operation.name === `${namespace}.${name}`,
      );
      const alternatives = operation.contract.input.properties.filters.items.oneOf;
      for (const kind of ["term", "terms"]) {
        const variant = alternatives.find(
          (variant: { properties: { kind: { const: string } } }) =>
            variant.properties.kind.const === kind,
        );
        const scalar = kind === "term" ? variant.properties.value : variant.properties.values.items;
        assert.deepEqual(
          scalar.anyOf.map((schema: { type: string }) => schema.type),
          ["string", "number", "boolean"],
        );
      }
    }
  }
});

test("search HTTP preserves nullable cursors and result metrics", {
  timeout: 25000,
}, async (t) => {
  const response = {
    took: 1,
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0 },
    hits: { hits: [{ _index: "sales", _id: "one", sort: [null] }] },
    aggregations: { total: { value: null } },
  };
  const f = await fixture(t, undefined, response);
  for (const namespace of ["elasticsearch", "opensearch"]) {
    const search = await f.callBody(
      namespace,
      `${namespace}.search`,
      JSON.stringify({
        input: { sort: [{ field: "missing", order: "asc" }], searchAfter: [null] },
      }),
    );
    assert.equal(search.status, 200, await search.clone().text());
    assert.deepEqual((await search.json()).result.nextSearchAfter, [null]);
    assert.deepEqual(JSON.parse(f.sent.at(-1)!).search_after, [null]);
    const report = await f.callRaw(namespace, "aggregations.query", "[]");
    assert.equal(report.status, 200, await report.clone().text());
    assert.deepEqual((await report.json()).result.result.aggregations, response.aggregations);
  }
  assert.equal(f.sent.length, 4);
});
