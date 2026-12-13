import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import type { ProviderOperation, ProviderResponse } from "../../src/extensions/provider.ts";

type SearchPrecisionFixture = {
  namespace: string;
  op(name: string): ProviderOperation;
  config: unknown;
  envelope: { hits: { hits: object[] } };
};

export function registerSearchPrecisionTests({
  namespace,
  op,
  config,
  envelope,
}: SearchPrecisionFixture) {
  const reply = (body: unknown): ProviderResponse => ({
    status: 200,
    headers: [],
    body: Readable.from([JSON.stringify(body)]),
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
}
