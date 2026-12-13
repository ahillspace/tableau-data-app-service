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
}
