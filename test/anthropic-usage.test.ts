import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { anthropicUsageProvider } from "../src/extensions/anthropic-usage/operations.ts";
import { destination } from "../src/router/router.ts";

const organizationId = "11111111-1111-4111-8111-111111111111",
  dates = { starting_at: "2026-09-01T00:00:00Z", ending_at: "2026-09-02T00:00:00Z" };
const group = {
  model: "model",
  workspace_id: "wrkspc_allowed",
  actor: { email: "private" },
  api_key_id: "private",
};
const usage = {
  uncached_input_tokens: 10,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 2 },
  cache_read_input_tokens: 20,
  output_tokens: 5,
  total_tokens: 37,
  requests: 3,
};
const costs = { amount: "12345.678901", list_amount: "23456.789012", currency: "USD", requests: 3 };
const code = {
  date: dates.starting_at,
  organization_id: organizationId,
  actor: { email_address: "private" },
  customer_type: "api",
  terminal_type: "vscode",
  subscription_type: null,
  is_remote: false,
  core_metrics: {
    num_sessions: 2,
    lines_of_code: { added: 10, removed: 3 },
    commits_by_claude_code: 1,
    pull_requests_by_claude_code: 1,
  },
  model_breakdown: [
    {
      model: "model",
      tokens: { input: 10, output: 2, cache_read: 3, cache_creation: 0 },
      estimated_cost: { amount: 12.5, currency: "USD" },
    },
  ],
};
function page(kind: string) {
  return {
    data: [
      kind === "claude-code.daily"
        ? code
        : { ...dates, group, ...(kind === "usage" ? { usage } : { cost: costs }) },
    ],
    has_more: true,
    next_page: "opaque",
    data_refreshed_at: dates.ending_at,
  };
}
async function run(kind: string, body: unknown, status = 200) {
  const op = anthropicUsageProvider.operations.find((o) => o.name === `anthropic-usage.${kind}`)!;
  return op.run({
    input: op.input.parse(kind === "claude-code.daily" ? { starting_at: "2026-09-01" } : dates),
    options: op.options.parse(
      kind === "claude-code.daily" ? { organizationId } : { workspaceIds: ["wrkspc_allowed"] },
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        const u = destination({ apiHosts: [r.host!] } as ConnectionDefinition, r.path, r.host).url;
        assert.equal(r.method, "GET");
        assert.equal(u.origin, "https://api.anthropic.com");
        assert.equal(r.headers?.find(([k]) => k === "anthropic-version")?.[1], "2026-10-21");
        if (kind !== "claude-code.daily") {
          assert.equal(u.searchParams.get("workspace_ids[]"), "wrkspc_allowed");
          assert.equal(u.searchParams.get("time_bucket_width"), "1d");
          assert.equal(
            r.headers?.find(([k]) => k === "anthropic-beta")?.[1],
            "analytics-usage-cost-2026-08-24",
          );
        }
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  }) as Promise<any>;
}
test("Anthropic current beta usage/cost preserves native units, snapshot and privacy", async () => {
  for (const kind of ["usage", "cost"]) {
    const r = await run(kind, page(kind));
    assert.doesNotMatch(JSON.stringify(r), /private|actor|api_key_id/);
    assert.equal(r.result.data_refreshed_at, dates.ending_at);
    assert.equal(r.result.next_page, "opaque");
    if (kind === "cost") {
      assert.equal(r.result.data[0].cost.amount, "12345.678901");
      assert.equal(r.costUnit, "USD cents (decimal string)");
    }
  }
});
test("Claude Code daily records omit actor identities and distinguish estimated cents", async () => {
  const r = await run("claude-code.daily", page("claude-code.daily"));
  assert.doesNotMatch(JSON.stringify(r), /private|email_address/);
  assert.equal(r.result.data[0].core_metrics.num_sessions, 2);
  assert.equal(r.result.data[0].model_breakdown[0].estimated_cost.amount, 12.5);
  assert.equal(r.costUnit, "USD cents (estimated)");
});
test("Anthropic rejects changed workspaces/days, bad monetary units and cursors", async () => {
  const p = page("cost") as any;
  p.data[0].cost.currency = "EUR";
  await assert.rejects(run("cost", p));
  const other = page("claude-code.daily") as any;
  other.data[0] = { ...code, organization_id: "22222222-2222-4222-8222-222222222222" };
  await assert.rejects(run("claude-code.daily", other));
  await assert.rejects(run("usage", { ...page("usage"), next_page: null }));
  await assert.rejects(run("usage", { error: { message: "private" } }, 429));
  assert.equal(
    anthropicUsageProvider.operations[0]!.options.safeParse({ groupBy: ["actor"] }).success,
    false,
  );
  assert.equal(
    anthropicUsageProvider.operations[0]!.input.safeParse({
      ...dates,
      ending_at: "2026-11-01T00:00:00Z",
    }).success,
    false,
  );
});
test("Anthropic reporting template restricts three actual read endpoints", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/anthropic-usage.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.ownership, "shared");
  assert.deepEqual(t.definition.credentialPlacement, { kind: "header", name: "x-api-key" });
  assert.equal(t.definition.apiHosts.length, 3);
  for (const h of t.definition.apiHosts)
    assert.throws(() =>
      destination({ apiHosts: [h] } as ConnectionDefinition, "/../../../messages", h),
    );
});

test("Anthropic snapshot freshness is explicit and filters cannot silently affect Claude Code", async () => {
  const incomplete = { ...page("usage"), data_refreshed_at: "2026-09-01T12:00:00Z" };
  assert.equal((await run("usage", incomplete)).freshness, "possibly-incomplete");
  assert.equal(
    (await run("usage", { data: [], has_more: false, next_page: null, data_refreshed_at: null }))
      .freshness,
    "unavailable",
  );
  const op = anthropicUsageProvider.operations[2]!;
  assert.equal(
    op.options.safeParse({ organizationId, workspaceIds: ["wrkspc_allowed"] }).success,
    false,
  );
  const malformed = page("usage") as any;
  malformed.data[0].starting_at = "not-a-date";
  await assert.rejects(run("usage", malformed));
});
