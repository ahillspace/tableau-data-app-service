import assert from "node:assert/strict";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/ebay-sell-oauth.json" with { type: "json" };
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

test("eBay seller consent uses the registered RuName for authorization and exchange while callback state remains local; refresh preserves the seller grant", {
  timeout: 25000,
}, async (t) => {
  class Ebay extends IntakeProvider {
    override outbound() {
      const transport = super.outbound(),
        send = transport.request.bind(transport);
      transport.request = (url: URL, init: OutboundRequest) => {
        assert.equal(url.origin, "https://api.ebay.com");
        assert.equal(init.privateHosts, false);
        const local = new URL(this.origin);
        local.pathname = url.pathname;
        return send(local, {
          ...init,
          headers: init.headers.filter(([name]) => name !== "host"),
          privateHosts: true,
        });
      };
      return transport;
    }
  }
  const p = await new Ebay().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const model = loadCatalog([template])[0]!.definition;
  assert.ok(model.authentication?.method === "authorization_code");
  const secret = "synthetic-ebay-secret",
    clientId = "test-seller-client",
    alias = "FixtureSeller-Store-RuName",
    name = "ebay-seller";
  const auth = {
    ...model.authentication,
    ebayRuName: alias,
    clientAuthentication: { method: "client_secret_basic" as const, clientId },
  };
  const definition = h.definition(name, {
    ...model,
    audience: [h.siteId],
    apiHosts: ["https://api.ebay.com/sell/inventory/v1"],
    authentication: auth,
    secrets: { clientSecret: secret },
    privateHosts: false,
  });
  for (const patch of [
    { ebayRuName: "https://outside.invalid/callback" },
    { authorizationEndpoint: "https://auth.sandbox.ebay.com/oauth2/authorize" },
    { tokenEndpoint: "https://other.invalid/oauth/token" },
    { refreshRedirectUri: true },
    { pkce: "S256" },
  ]) {
    assert.equal(
      (
        await h.request("/v1/admin/definitions", {
          method: "POST",
          json: { ...definition, authentication: { ...auth, ...patch } },
        })
      ).status,
      400,
    );
  }
  const def = await h.create(definition);
  const begun = await h.request("/v1/definitions/" + name + "/connect", {
    method: "POST",
    bearer: h.app.bearer,
    json: {},
  });
  assert.equal(begun.status, 201);
  const popup = await h.request(new URL((await begun.json()).url).pathname, {
    headers: { cookie: h.cookie },
  });
  assert.equal(popup.status, 302);
  const providerUrl = new URL(popup.headers.get("location")!);
  assert.equal(providerUrl.origin, "https://auth.ebay.com");
  assert.equal(providerUrl.searchParams.get("redirect_uri"), alias);
  assert.equal(providerUrl.searchParams.get("client_id"), clientId);
  assert.equal(providerUrl.searchParams.has("code_challenge"), false);
  assert.ok(!providerUrl.href.includes(secret));
  const state = providerUrl.searchParams.get("state");
  assert.ok(state);
  const callback = (s: string) =>
    h.request(
      "/v1/oauth/callback?" + new URLSearchParams({ code: "private-seller-code", state: s }),
      { headers: { cookie: h.cookie } },
    );
  assert.ok((await callback("other-state")).status >= 400);
  const first = "private-seller-access-a",
    second = "private-seller-access-b",
    refresh = "private-seller-refresh";
  const expectAuth = (r: { headers: Record<string, unknown> }) =>
    assert.equal(
      r.headers.authorization,
      "Basic " + Buffer.from(clientId + ":" + secret).toString("base64"),
    );
  p.expect(
    "/identity/v1/oauth2/token",
    (r) => {
      expectAuth(r);
      assert.equal(r.method, "POST");
      assert.deepEqual(Object.fromEntries(r.form), {
        grant_type: "authorization_code",
        code: "private-seller-code",
        redirect_uri: alias,
      });
    },
    {
      json: {
        access_token: first,
        expires_in: 120,
        refresh_token: refresh,
        token_type: "User Access Token",
      },
    },
  );
  assert.equal((await callback(state)).status, 200);
  assert.ok((await callback(state)).status >= 400);
  const use = (value: string) =>
    p.expect("/sell/inventory/v1/inventory_item", (r) =>
      assert.equal(r.headers.authorization, "Bearer " + value),
    );
  use(first);
  assert.equal((await other.native(name, "/inventory_item")).status, 200);
  h.identity.clock.offsetMs += 121000;
  p.expect(
    "/identity/v1/oauth2/token",
    (r) => {
      expectAuth(r);
      assert.deepEqual(Object.fromEntries(r.form), {
        grant_type: "refresh_token",
        refresh_token: refresh,
      });
    },
    { json: { access_token: second, expires_in: 3600, token_type: "User Access Token" } },
  );
  use(second);
  assert.equal((await other.native(name, "/inventory_item")).status, 200);
  p.assertComplete();
  await h.assertSafe(
    [secret, first, second, refresh, "private-seller-code"],
    [JSON.stringify(def), providerUrl.href],
  );
});
