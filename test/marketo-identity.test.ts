import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

const origin = "https://example-123.mktorest.com";
const clientId = "fixture-client";
const originalSecret = "synthetic-first+&=secret",
  rotatedSecret = "synthetic-next+&=secret";
const owner = "api-owner@example.invalid";
test("Marketo Identity confines LaunchPoint secrets to one token request and reuses and rotates sealed expiring grants across replicas", {
  timeout: 20000,
}, async (t) => {
  class MarketoIdentity extends IntakeProvider {
    override outbound() {
      const transport = super.outbound(),
        send = transport.request.bind(transport);
      transport.request = (url: URL, init: OutboundRequest) => {
        assert.equal(url.origin, origin);
        assert.equal(init.privateHosts, false);
        const target = new URL(this.origin);
        target.pathname = url.pathname;
        target.search = url.search;
        return send(target, {
          ...init,
          headers: init.headers.filter(([name]) => name.toLowerCase() !== "host"),
          privateHosts: true,
        });
      };
      return transport;
    }
  }
  const p = await new MarketoIdentity().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const template = templates.find((t) => t.id === "marketo-custom-service")!.definition;
  assert.ok(template.authentication?.method === "client_credentials");
  const auth = {
    ...template.authentication,
    tokenEndpoint: origin + "/identity/oauth/token",
    clientAuthentication: { method: "client_secret_post" as const, clientId },
  };
  const def = h.definition("launchpoint", {
    ...template,
    authentication: auth,
    apiHosts: [origin + "/rest"],
    audience: [h.siteId],
    secrets: { clientSecret: originalSecret },
  });
  for (const patch of [
    { privateHosts: true },
    { ownership: "personal" },
    { scopes: ["read"] },
    { apiHosts: [origin + "/rest", "https://shared.invalid"] },
    { apiHosts: ["https://other.mktorest.com/rest"] },
    { credentialPlacement: { kind: "query", name: "access_token" } },
    { authentication: { ...auth, tokenEndpoint: origin + "/identity/oauth/token?other=x" } },
    {
      authentication: { ...auth, tokenEndpoint: "https://notmarketo.invalid/identity/oauth/token" },
    },
    { authentication: { ...auth, tokenParameters: { redirect: "x" } } },
    {
      authentication: {
        ...auth,
        response: { ...auth.response, mapping: { accessToken: ["access_token"] } },
      },
    },
  ]) {
    const rejected = await h.request("/v1/admin/definitions", {
      method: "POST",
      json: { ...def, ...patch },
    });
    assert.equal(rejected.status, 400);
  }
  const view = await h.create(def);
  const token = (secret: string, result: unknown) =>
    p.expect(
      "/identity/oauth/token",
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.body.length, 0);
        assert.equal(r.headers.authorization, undefined);
        assert.deepEqual(Object.fromEntries(r.url.searchParams), {
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: secret,
        });
        assert.equal([...r.url.searchParams].length, 3);
      },
      { json: result },
    );
  const bearer = (value: string) => ({
    access_token: value,
    token_type: "bearer",
    expires_in: 120,
    scope: owner,
  });
  const business = (value: string) =>
    p.expect(
      "/rest/v1/activities/types.json",
      (r) => {
        assert.equal(r.method, "GET");
        assert.equal(r.headers.authorization, "Bearer " + value);
        assert.deepEqual([...r.url.searchParams], []);
      },
      { json: { success: true, result: [] } },
    );
  const read = (replica: typeof other) =>
    replica.native("launchpoint", "/v1/activities/types.json");
  const first = "test-marketo-a",
    second = "test-marketo-b",
    third = "test-marketo-c";
  token(originalSecret, bearer(first));
  business(first);
  business(first);
  assert.deepEqual(
    (await Promise.all([read(h), read(other)])).map((r) => r.status),
    [200, 200],
  );
  assert.equal(p.count("/identity/oauth/token"), 1);
  h.identity.clock.offsetMs += 121000;
  token(originalSecret, bearer(second));
  business(second);
  assert.equal((await read(other)).status, 200);
  const changed = await h.request("/v1/admin/definitions/launchpoint/secrets", {
    method: "PUT",
    json: { expectedVersion: view.version, secrets: { clientSecret: rotatedSecret } },
  });
  assert.equal(changed.status, 200);
  token(rotatedSecret, bearer(third));
  business(third);
  assert.equal((await read(other)).status, 200);
  h.identity.clock.offsetMs += 121000;
  token(rotatedSecret, { access_token: "unexpiring-unsafe", token_type: "bearer" });
  const bad = await read(other);
  assert.ok(bad.status >= 400);
  assert.equal(p.count("/rest/v1/activities/types.json"), 4);
  p.assertComplete();
  await h.assertSafe(
    [originalSecret, rotatedSecret, owner, first, second, third, "unexpiring-unsafe"],
    [JSON.stringify(view), await changed.text(), await bad.text()],
  );
});
