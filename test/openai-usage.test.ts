import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { openaiUsageProvider } from "../src/extensions/openai-usage/operations.ts";
import { destination } from "../src/router/router.ts";

const input = { start_time: 1767225600, end_time: 1767312000 };
const page = (costs = false) => ({
  object: "page",
  has_more: true,
  next_page: "opaque",
  data: [
    {
      object: "bucket",
      ...input,
      results: [
        costs
          ? {
              object: "organization.costs.result",
              amount: { value: 1.25, currency: "usd" },
              line_item: "API",
              project_id: "proj_allowed",
              user_id: "private",
            }
          : {
              object: "organization.usage.completions.result",
              input_tokens: 100,
              output_tokens: 10,
              num_model_requests: 2,
              model: "model",
              api_key_id: "private",
              user_id: "private",
            },
      ],
    },
  ],
});
async function run(costs: boolean, body: unknown, status = 200) {
  const op = openaiUsageProvider.operations[costs ? 1 : 0]!;
  return op.run({
    input: op.input.parse(input),
    options: op.options.parse({ projectIds: ["proj_allowed"] }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        const target = destination({ apiHosts: [r.host!] } as ConnectionDefinition, r.path, r.host);
        assert.equal(
          target.url.pathname,
          `/v1/organization/${costs ? "costs" : "usage/completions"}`,
        );
        assert.equal(r.method, "GET");
        assert.equal(target.url.searchParams.get("project_ids"), "proj_allowed");
        assert.equal(target.url.searchParams.get("bucket_width"), "1d");
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  }) as Promise<any>;
}
test("OpenAI dedicated read subtrees retain token counts, monetary units and opaque page", async () => {
  for (const costs of [false, true]) {
    const r = await run(costs, page(costs));
    assert.equal(r.result.next_page, "opaque");
    assert.doesNotMatch(JSON.stringify(r), /private/);
    if (costs)
      assert.deepEqual(r.result.data[0].results[0].amount, { value: 1.25, currency: "usd" });
    else assert.equal(r.result.data[0].results[0].input_tokens, 100);
  }
});
test("OpenAI never sums mixed currency or manufactures a missing amount", async () => {
  const p = page(true);
  (p.data[0]!.results as unknown[]).push(
    { object: "organization.costs.result", amount: { value: 2, currency: "eur" } },
    { object: "organization.costs.result", amount: null },
  );
  const r = await run(true, p);
  assert.equal(r.result.data[0].results.length, 3);
  assert.equal(r.result.data[0].results[1].amount.currency, "eur");
  assert.equal(r.result.data[0].results[2].amount, null);
  assert.equal(r.total, undefined);
});
test("OpenAI rejects unbounded windows, forbidden group dimensions, bad pages and upstream errors", async () => {
  const op = openaiUsageProvider.operations[0]!;
  assert.equal(
    op.input.safeParse({ ...input, end_time: input.start_time + 32 * 86400 }).success,
    false,
  );
  assert.equal(op.input.safeParse({ ...input, start_time: input.start_time + 1 }).success, false);
  assert.equal(op.options.safeParse({ groupBy: ["api_key_id"] }).success, false);
  await assert.rejects(run(false, { ...page(), next_page: null }));
  const wrong = page(true);
  wrong.data[0]!.results[0]!.project_id = "proj_other";
  await assert.rejects(run(true, wrong));
  await assert.rejects(run(false, { message: "private" }, 429));
});
test("OpenAI reporting preset is shared Admin key routing, distinct from inference", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/openai-usage.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.ownership, "shared");
  assert.deepEqual(t.definition.apiHosts, [
    "https://api.openai.com/v1/organization/usage",
    "https://api.openai.com/v1/organization/costs",
  ]);
  for (const h of t.definition.apiHosts)
    assert.throws(() =>
      destination({ apiHosts: [h] } as ConnectionDefinition, "/../../responses", h),
    );
});
