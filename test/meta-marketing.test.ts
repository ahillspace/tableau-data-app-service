import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import {
  metaMarketingVersion,
  metamarketingProvider,
} from "../src/extensions/meta-marketing/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

async function call(n: number, body: unknown, status = 200) {
  const op = metamarketingProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(n ? { adAccountId: "123" } : {}),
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
test("Meta version/account boundaries and three GET reporting contracts never return token-bearing next URLs", async () => {
  new Extensions({ providerPackages: [metamarketingProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/meta-marketing.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts[0], `https://graph.facebook.com/${metaMarketingVersion}`);
  const rows = [
    {
      id: "act_123",
      account_id: "123",
      currency: "GBP",
      timezone_name: "Europe/London",
      owner: { email: "omit" },
    },
    { id: "456", account_id: "123", name: "Campaign" },
    {
      account_id: "123",
      account_currency: "GBP",
      date_start: "2026-11-01",
      date_stop: "2026-11-07",
      spend: "123456789.12345",
      impressions: "12345678901234567890",
      actions: [{ action_type: "purchase", value: "3.5" }],
    },
  ];
  for (let n = 0; n < 3; n++) {
    const { output, request } = await call(n, {
      data: [rows[n]],
      paging: {
        cursors: { after: "opaque+/==" },
        next: "https://graph.facebook.com/page?access_token=fixture-secret",
      },
    });
    assert.equal(request?.method, "GET");
    assert.equal(request?.host, `https://graph.facebook.com/${metaMarketingVersion}`);
    assert.ok(!JSON.stringify(output).includes("fixture-secret"));
    assert.equal((output as { after: string }).after, "opaque+/==");
    assert.ok(!JSON.stringify(output).includes("omit"));
    if (n === 2) {
      const q = new URL(request!.path, request!.host).searchParams;
      assert.equal(q.get("time_increment"), "1");
      assert.equal(q.has("action_report_time"), false);
      assert.ok(!q.get("fields")?.includes("campaign_id"));
      assert.ok(JSON.stringify(output).includes("12345678901234567890"));
    }
  }
});
test("Meta wrong account, malformed paging/window, HTTP failures and missing observations remain distinct", async () => {
  await assert.rejects(call(1, { data: [{ id: "campaign", account_id: "999" }] }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, { data: [], paging: { next: "https://graph.facebook.com/page" } }), {
    code: "provider-invalid-response",
  });
  assert.throws(() =>
    metamarketingProvider.operations[2]!.input.parse({ since: "2025-01-01", until: "2025-03-01" }),
  );
  await assert.rejects(call(0, { error: { code: 190 } }, 400), { code: "provider-http-error" });
  const empty = await call(2, { data: [] });
  assert.deepEqual(empty.output, { data: [], after: null });
});
