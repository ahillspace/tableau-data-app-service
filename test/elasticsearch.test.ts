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
import { elasticsearchProvider as provider } from "../src/extensions/elasticsearch/operations.ts";
import { destination } from "../src/router/router.ts";

const namespace = "elasticsearch";
const template = JSON.parse(
  readFileSync(
    new URL(`../src/catalog/templates/${namespace}-basic.json`, import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "search-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const config = { clusterOrigin: "https://tenant.invalid", index: "sales-2026" };
const registry = new Extensions({ providerPackages: [provider] });
function op(name: string) {
  const r = registry.resolve(
    `${namespace}.${name}`,
    { contractMajor: 1, enabled: true, options: config },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const envelope = {
  took: 1,
  timed_out: false,
  _shards: { total: 2, successful: 2, failed: 0 },
  hits: {
    total: { value: 10000, relation: "gte" },
    max_score: null,
    hits: [
      {
        _index: "sales-2026",
        _id: "abc",
        _score: null,
        fields: { "category.keyword": ["book"], private: ["secret"] },
        _source: { private: "secret" },
        sort: ["book", "abc"],
      },
    ],
  },
};
const caps = {
  indices: ["sales-2026"],
  fields: {
    amount: {
      double: {
        type: "double",
        searchable: true,
        aggregatable: true,
        non_aggregatable_indices: ["sales-old"],
      },
    },
  },
};
const reply = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
test(`${namespace} search uses scoped POST, selected docvalues and explicit total relation`, async () => {
  const o = op("search");
  const result = await o.run({
    input: o.input.parse({
      fields: ["category.keyword"],
      filters: [
        { kind: "term", field: "status", value: "paid" },
        { kind: "range", field: "amount", gte: 1 },
      ],
      sort: [
        { field: "category.keyword", order: "asc" },
        { field: "document_id", order: "asc" },
      ],
      searchAfter: ["book", "aaa"],
    }),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(req.method, "POST");
        assert.equal(
          destination(definition, req.path, req.host).url.pathname,
          "/sales-2026/_search",
        );
        const body = JSON.parse(req.body as string);
        assert.equal(body._source, false);
        assert.deepEqual(body.docvalue_fields, ["category.keyword"]);
        assert.deepEqual(body.search_after, ["book", "aaa"]);
        assert.deepEqual(body.query.bool.filter, [
          { term: { status: "paid" } },
          { range: { amount: { gte: 1 } } },
        ]);
        assert.equal(body.timeout, "10000ms");
        return reply(envelope);
      },
    },
  });
  o.output.parse(result);
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal((result as { result: typeof envelope }).result.hits.total.relation, "gte");
  assert.deepEqual((result as { nextSearchAfter: unknown }).nextSearchAfter, ["book", "abc"]);
});
test(`${namespace} timeout/shard failures preserve partial rows and safe failure metadata`, async () => {
  const o = op("search");
  const result = await o.run({
    input: o.input.parse({}),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return reply({
          ...envelope,
          timed_out: true,
          _shards: {
            total: 2,
            successful: 1,
            failed: 1,
            failures: [
              {
                shard: 1,
                index: "sales-2026",
                reason: { type: "query_shard_exception", reason: "private" },
              },
            ],
          },
        });
      },
    },
  });
  assert.equal((result as { outcome: string }).outcome, "partial");
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal((result as { result: typeof envelope }).result.hits.hits.length, 1);
});
test(`${namespace} aggregation emits fixed DSL and preserves approximation information`, async () => {
  const o = op("aggregations.query");
  const aggregations = {
    buckets: {
      doc_count_error_upper_bound: 4,
      sum_other_doc_count: 99,
      buckets: [{ key: "book", doc_count: 10, total: { value: 12 } }],
    },
  };
  const result = await o.run({
    input: o.input.parse({
      metrics: [{ name: "total", kind: "sum", field: "amount" }],
      bucket: { kind: "terms", field: "category.keyword", size: 10 },
    }),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const body = JSON.parse(req.body as string);
        assert.equal(body.size, 0);
        assert.deepEqual(body.aggs, {
          buckets: {
            terms: { field: "category.keyword", size: 10, show_term_doc_count_error: true },
            aggs: { total: { sum: { field: "amount" } } },
          },
        });
        return reply({ ...envelope, hits: { hits: [] }, aggregations });
      },
    },
  });
  assert.deepEqual(
    (result as { result: { aggregations: unknown } }).result.aggregations,
    aggregations,
  );
});
test(`${namespace} fieldcaps retain per-index type conflicts`, async () => {
  const o = op("fields.capabilities");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(req.method, "GET");
        const url = destination(definition, req.path, req.host).url;
        assert.equal(url.pathname, "/sales-2026/_field_caps");
        assert.equal(url.searchParams.get("fields"), "amount,category.keyword");
        return reply(caps);
      },
    },
  });
  assert.deepEqual((result as { result: unknown }).result, caps);
});
test(`${namespace} fieldcaps retain partial index evidence and confirmed mappings`, async () => {
  const operation = op("fields.capabilities");
  const safeFailure = {
    indices: ["sales-unavailable"],
    failure: { error: { type: "no_shard_available_action_exception" } },
  };
  const cases = [
    { metadata: { failed_indices: 1, failures: [safeFailure] }, outcome: "partial" },
    { metadata: { failed_indices: 1 }, outcome: "partial" },
    { metadata: { failures: [safeFailure] }, outcome: "partial" },
    { metadata: { _shards: { total: 2, successful: 1, failed: 1 } }, outcome: "partial" },
    { metadata: { failed_indices: 0, failures: [] }, outcome: "success" },
    { metadata: {}, outcome: "success" },
  ];
  for (const { metadata, outcome } of cases) {
    let calls = 0;
    const result = await operation.run({
      input: operation.input.parse(operation.example),
      options: operation.options.parse({ ...config, index: "sales-alias" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.path.startsWith("/sales-alias/_field_caps?"), true);
          return reply({ ...caps, ...metadata });
        },
      },
    });
    const parsed = operation.output.parse(result) as { outcome: string; result: unknown };
    assert.equal(parsed.outcome, outcome, JSON.stringify(metadata));
    assert.deepEqual(parsed.result, { ...caps, ...metadata });
    assert.equal(calls, 1);
  }
});

test(`${namespace} fieldcaps expose safe index failure summaries without diagnostics`, async () => {
  const operation = op("fields.capabilities");
  const result = await operation.run({
    input: operation.input.parse(operation.example),
    options: operation.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return reply({
          ...caps,
          failed_indices: 1,
          failures: [
            {
              indices: ["sales-unavailable"],
              failure: {
                error: {
                  type: "no_shard_available_action_exception",
                  reason: "private provider diagnostic",
                  stack_trace: "private provider trace",
                  caused_by: { type: "exception", reason: "private nested reason" },
                  root_cause: [{ type: "exception", reason: "private root reason" }],
                },
              },
            },
          ],
        });
      },
    },
  });
  const parsed = operation.output.parse(result) as { outcome: string; result: unknown };
  assert.equal(parsed.outcome, "partial");
  assert.deepEqual(parsed.result, {
    ...caps,
    failed_indices: 1,
    failures: [
      {
        indices: ["sales-unavailable"],
        failure: { error: { type: "no_shard_available_action_exception" } },
      },
    ],
  });
  assert.equal(JSON.stringify(parsed).includes("private"), false);
});

test(`${namespace} fieldcaps reject malformed index failure evidence without replay`, async () => {
  const operation = op("fields.capabilities");
  for (const metadata of [
    { failed_indices: -1 },
    { failed_indices: 1.5 },
    { failed_indices: "1" },
    { failures: {} },
    { failures: [{ indices: "sales-unavailable", failure: { error: { type: "exception" } } }] },
  ]) {
    let calls = 0;
    await assert.rejects(
      operation.run({
        input: operation.input.parse(operation.example),
        options: operation.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return reply({ ...caps, ...metadata });
          },
        },
      }),
      { code: "elasticsearch-invalid-response", upstream: "may-have-been-sent" },
    );
    assert.equal(calls, 1);
  }
});
test(`${namespace} strict input rejects scripts, index expansion and unsafe continuation`, () => {
  const o = op("search");
  for (const value of [
    { script: { source: "anything" } },
    { query: { match_all: {} } },
    { searchAfter: ["x"] },
    { sort: [{ field: "x", order: "asc" }], searchAfter: ["x", "y"] },
    { fields: ["*"] },
    { size: 501 },
  ])
    assert.equal(o.input.safeParse(value).success, false);
  for (const index of ["*", "_all", "sales,private", "../private", "cluster:sales"])
    assert.equal(o.options.safeParse({ ...config, index }).success, false);
  for (const clusterOrigin of [
    "http://tenant.invalid",
    "https://user:pass@tenant.invalid",
    "https://tenant.invalid/path",
  ])
    assert.equal(o.options.safeParse({ ...config, clusterOrigin }).success, false);
  assert.equal(
    op("aggregations.query").input.safeParse({
      metrics: [{ name: "total", kind: "sum", field: "amount" }],
      bucket: {
        kind: "date_histogram",
        field: "time",
        calendarInterval: "day",
        start: "2026-01-01T00:00:00Z",
        end: "2027-01-01T00:00:00Z",
      },
    }).success,
    false,
  );
});
test(`${namespace} safe provider failures are single-attempt`, async () => {
  const o = op("search");
  for (const [status, body, code] of [
    [200, {}, `${namespace}-invalid-response`],
    [403, { error: "secret" }, `${namespace}-http-error`],
    [429, { error: "secret" }, `${namespace}-rate-limited`],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse({}),
        options: o.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return reply(body, status);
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
test(`${namespace} static Basic and exact host binding`, () => {
  const request = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(request, template.definition.credentialPlacement, {
    input: { kind: "basic", username: "fixture", password: "password" },
  } as StoredCredential);
  assert.equal(
    request.headers[0]?.[1],
    `Basic ${Buffer.from("fixture:password").toString("base64")}`,
  );
  assert.throws(() => destination(definition, "/sales/_search", "https://another.invalid"));
});

test("Elasticsearch API key uses encoded key with native prefix", () => {
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/elasticsearch-api-key.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: "key-fixture" }, { siteIds: new Set() }).errors,
    [],
  );
  const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, t.definition.credentialPlacement, {
    input: { kind: "token", value: "ZW5jb2RlZA==" },
  } as StoredCredential);
  assert.deepEqual(req.headers, [["Authorization", "ApiKey ZW5jb2RlZA=="]]);
});

test(`${namespace} selected fields reject imprecise integer identifiers without replay`, async () => {
  const operation = op("search");
  for (const integer of ["9007199254740992", "9007199254740993", "-9007199254740993"]) {
    let calls = 0;
    const raw = JSON.stringify({
      ...envelope,
      hits: {
        ...envelope.hits,
        hits: [{ ...envelope.hits.hits[0], fields: { customer: [{ nested: "RAW_INTEGER" }] } }],
      },
    }).replace('"RAW_INTEGER"', integer);
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ fields: ["customer"] }),
        options: operation.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          request: async () => {
            calls++;
            return { status: 200, headers: [], body: Readable.from([raw]) };
          },
        },
      }),
      { code: `${namespace}-invalid-response`, upstream: "may-have-been-sent" },
    );
    assert.equal(calls, 1);
  }
});

test(`${namespace} selected fields retain safe numbers and exact string identifiers`, async () => {
  const operation = op("search");
  const fields = {
    customer: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1.25, "9007199254740993", null],
  };
  const result = await operation.run({
    input: operation.input.parse({ fields: ["customer"] }),
    options: operation.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      request: async () =>
        reply({
          ...envelope,
          hits: {
            ...envelope.hits,
            hits: [
              { ...envelope.hits.hits[0], fields: { ...fields, private: [9007199254740992] } },
            ],
          },
        }),
    },
  });
  const parsed = operation.output.parse(result) as {
    result: { hits: { hits: { fields: unknown }[] } };
  };
  assert.deepEqual(parsed.result.hits.hits[0]!.fields, fields);
});

test(`${namespace} terms buckets reject imprecise numeric identities without replay`, async () => {
  const operation = op("aggregations.query");
  for (const keys of [
    ["9007199254740992", "9007199254740993"],
    ["-9007199254740993", "-9007199254740992"],
  ]) {
    let calls = 0;
    const raw = JSON.stringify({
      ...envelope,
      hits: { hits: [] },
      aggregations: {
        buckets: {
          buckets: [
            { key: "FIRST_KEY", doc_count: 1 },
            { key: "SECOND_KEY", doc_count: 1 },
          ],
        },
      },
    })
      .replace('"FIRST_KEY"', keys[0]!)
      .replace('"SECOND_KEY"', keys[1]!);
    await assert.rejects(
      operation.run({
        input: operation.input.parse({
          metrics: [{ name: "total", kind: "sum", field: "amount" }],
          bucket: { kind: "terms", field: "customer" },
        }),
        options: operation.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { status: 200, headers: [], body: Readable.from([raw]) };
          },
        },
      }),
      { code: `${namespace}-invalid-response`, upstream: "may-have-been-sent" },
    );
    assert.equal(calls, 1);
  }
});

test(`${namespace} terms buckets retain safe numeric and exact string keys and native metrics`, async () => {
  const operation = op("aggregations.query");
  const aggregations = {
    buckets: {
      doc_count_error_upper_bound: 0,
      sum_other_doc_count: 0,
      buckets: [
        Number.MAX_SAFE_INTEGER,
        Number.MIN_SAFE_INTEGER,
        1.25,
        "9007199254740992",
        "9007199254740993",
      ].map((key) => ({ key, doc_count: 1, total: { value: 1e20 } })),
    },
  };
  const result = await operation.run({
    input: operation.input.parse({
      metrics: [{ name: "total", kind: "sum", field: "amount" }],
      bucket: { kind: "terms", field: "customer" },
    }),
    options: operation.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return reply({ ...envelope, hits: { hits: [] }, aggregations });
      },
    },
  });
  operation.output.parse(result);
  assert.deepEqual(
    (result as { result: { aggregations: unknown } }).result.aggregations,
    aggregations,
  );
});
