import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { cohereProvider } from "../src/extensions/cohere/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const meta = {
  billed_units: { input_tokens: 12, search_units: 1 },
  tokens: { input_tokens: 15, output_tokens: 0 },
  warnings: ["provider note"],
};
async function call(n: number, body: unknown, status = 200) {
  const op = cohereProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(
      n
        ? { model: "fixture-rerank", maxTokensPerDoc: 1024 }
        : { model: "fixture-embed", dimensions: 2, requestOutputDimension: true },
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Cohere registers sealed Bearer template and v2 float embed/rerank contracts retain distinct metering", async () => {
  new Extensions({ providerPackages: [cohereProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/cohere.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const embed = await call(0, { id: "e", embeddings: { float: [[0.1, 0.2]] }, meta });
  const body = JSON.parse(embed.request!.body as string);
  assert.equal(embed.request?.path, "/v2/embed");
  assert.equal(body.model, "fixture-embed");
  assert.equal(body.truncate, "NONE");
  assert.deepEqual(body.embedding_types, ["float"]);
  assert.equal(body.output_dimension, 2);
  assert.deepEqual((embed.output as { meta: unknown }).meta, meta);
  const rank = await call(1, {
    results: [
      { index: 1, relevance_score: 0.9 },
      { index: 0, relevance_score: 0.1 },
    ],
    meta,
  });
  assert.equal(rank.request?.path, "/v2/rerank");
  assert.equal(JSON.parse(rank.request!.body as string).max_tokens_per_doc, 1024);
  assert.equal((rank.output as { results: { index: number }[] }).results[0]?.index, 1);
});
test("Cohere rejects vector count/dimensions, duplicate/out-of-range rank indexes, bounds and HTTP errors", async () => {
  await assert.rejects(call(0, { id: "e", embeddings: { float: [[1]] } }), {
    code: "provider-invalid-response",
  });
  for (const results of [
    [{ index: 2, relevance_score: 0.5 }],
    [
      { index: 0, relevance_score: 0.5 },
      { index: 0, relevance_score: 0.1 },
    ],
  ])
    await assert.rejects(call(1, { results }), { code: "provider-invalid-response" });
  assert.throws(() =>
    cohereProvider.operations[0]!.input.parse({
      texts: Array(97).fill("a"),
      inputType: "search_query",
    }),
  );
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
