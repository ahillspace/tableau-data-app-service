import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { pinterestadsProvider } from "../src/extensions/pinterest-ads/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

function template(name: string) {
  return JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
  );
}
async function call(n: number, body: unknown, status = 200) {
  const op = pinterestadsProvider.operations[n]!;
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
test("Pinterest scoped OAuth/continuous refresh and separate static preset validate", () => {
  new Extensions({ providerPackages: [pinterestadsProvider] });
  for (const name of ["pinterest-ads", "pinterest-ads-token"]) {
    const t = template(name);
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.equal(t.definition.apiHosts[0], "https://api.pinterest.com/v5");
  }
  const d = template("pinterest-ads").definition;
  assert.deepEqual(d.scopes, ["ads:read"]);
  assert.equal(d.authentication.clientAuthentication.method, "client_secret_basic");
  assert.equal(d.authentication.tokenParameters.continuous_refresh, "true");
});
test("Pinterest confidential form token exchange and refresh rotate/expire through actual engine", async () => {
  const d = template("pinterest-ads").definition as ConnectionDefinition;
  const now = new Date("2026-11-24T00:00:00Z");
  let calls = 0;
  const outbound = {
    async request(url: URL, r: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), "https://api.pinterest.com/v5/oauth/token");
      assert.ok(
        r.headers.some(
          ([k, v]) =>
            k === "authorization" &&
            v === `Basic ${Buffer.from("YOUR_PINTEREST_APP_ID:fixture-secret").toString("base64")}`,
        ),
      );
      const q = new URLSearchParams(r.body);
      assert.equal(q.get("continuous_refresh"), "true");
      assert.ok(["authorization_code", "refresh_token"].includes(q.get("grant_type")!));
      return {
        status: 200,
        headers: [],
        body: Readable.from([
          JSON.stringify({
            access_token: "fixture-access",
            refresh_token: "rotated-fixture-refresh",
            expires_in: 3600,
            scope: "ads:read",
            token_type: "bearer",
          }),
        ]),
      };
    },
  } as unknown as Outbound;
  for (const params of [
    {
      grant_type: "authorization_code",
      code: "fixture",
      redirect_uri: "https://service.invalid/callback",
    },
    { grant_type: "refresh_token", refresh_token: "fixture-refresh" },
  ]) {
    const r = await tokenRequest(
      outbound,
      d,
      { clientSecret: "fixture-secret" },
      params,
      params.grant_type === "refresh_token",
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(d.authentication.method === "authorization_code");
    const tokens = readTokens(d.authentication.response, r, now);
    assert.equal(tokens.kind, "ok");
    assert.ok(tokens.kind === "ok");
    assert.equal(tokens.credential.refreshToken, "rotated-fixture-refresh");
    assert.equal(tokens.credential.expiresAt, "2026-11-24T01:00:00.000Z");
    assert.deepEqual(tokens.scopes, ["ads:read"]);
  }
  assert.equal(calls, 2);
});
test("Pinterest four scoped read paths preserve micro-currency and requested attribution without owner details", async () => {
  const fixtures = [
    {
      items: [{ id: "123", currency: "GBP", name: "Ads", owner: { username: "omit" } }],
      bookmark: "opaque+/==",
    },
    { items: [{ id: "123456789", ad_account_id: "123", name: "Campaign" }], bookmark: null },
    [
      {
        AD_ACCOUNT_ID: "123",
        DATE: "2026-11-01",
        SPEND_IN_MICRO_DOLLAR: "9007199254740993",
        TOTAL_CONVERSIONS: 2.5,
      },
    ],
    [{ CAMPAIGN_ID: "123456789", DATE: "2026-11-01", SPEND_IN_MICRO_DOLLAR: 1234567 }],
  ];
  for (let n = 0; n < 4; n++) {
    const { output, request } = await call(n, fixtures[n]);
    assert.equal(request?.method, "GET");
    assert.equal(request?.host, "https://api.pinterest.com/v5");
    assert.ok(!JSON.stringify(output).includes("omit"));
    if (n >= 2) {
      const q = new URL(request!.path, request!.host).searchParams;
      assert.equal(q.get("click_window_days"), "30");
      assert.equal(q.get("view_window_days"), "1");
      assert.equal(q.get("reporting_timezone"), "PINTEREST_TIME_ZONE");
      assert.equal(
        (output as { requestedAttribution: { conversionReportTime: string } }).requestedAttribution
          .conversionReportTime,
        "TIME_OF_AD_ACTION",
      );
      if (n === 3) assert.equal(q.get("campaign_ids"), "123456789");
    }
  }
});
test("Pinterest wrong account/campaign, unsafe numeric micro-money, long intervals and rate errors fail", async () => {
  await assert.rejects(call(1, { items: [{ id: "1", ad_account_id: "999" }] }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(3, [{ CAMPAIGN_ID: "999" }]), { code: "provider-invalid-response" });
  await assert.rejects(
    call(2, [{ AD_ACCOUNT_ID: "123", SPEND_IN_MICRO_DOLLAR: 9007199254740992 }]),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    pinterestadsProvider.operations[2]!.input.parse({
      startDate: "2025-01-01",
      endDate: "2025-04-01",
    }),
  );
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
