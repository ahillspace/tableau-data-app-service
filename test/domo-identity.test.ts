import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

test("Domo sends only grant and data scope in the Identity query and limits renewed bearers to the dataset base", {
  timeout: 20000,
}, async (t) => {
  class Domo extends IntakeProvider {
    override outbound() {
      const transport = super.outbound(),
        send = transport.request.bind(transport);
      transport.request = (url: URL, init: OutboundRequest) => {
        assert.equal(url.origin, "https://api.domo.com");
        assert.equal(init.privateHosts, false);
        const destination = new URL(this.origin);
        destination.pathname = url.pathname;
        destination.search = url.search;
        return send(destination, {
          ...init,
          headers: init.headers.filter(([name]) => name.toLowerCase() !== "host"),
          privateHosts: true,
        });
      };
      return transport;
    }
  }
  const p = await new Domo().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const name = "domo-reports",
    template = templates.find((t) => t.id === "domo")!.definition;
  assert.ok(template.authentication?.method === "client_credentials");
  const clientId = "dataset-reader",
    secret = "synthetic-domo-secret",
    role = "example-owner",
    auth = {
      ...template.authentication,
      clientAuthentication: { method: "client_secret_basic" as const, clientId },
    };
  const def = h.definition(name, {
    ...template,
    authentication: auth,
    audience: [h.siteId],
    secrets: { clientSecret: secret },
  });
  for (const patch of [
    { apiHosts: ["https://api.domo.com/v1"] },
    { authentication: { ...auth, tokenEndpoint: "https://other.invalid/oauth/token" } },
    {
      authentication: { ...auth, clientAuthentication: { method: "client_secret_post", clientId } },
    },
    { scopes: ["data", "user"] },
    { authentication: { ...auth, scopeParameter: { name: "other", separator: " " } } },
  ]) {
    assert.equal(
      (await h.request("/v1/admin/definitions", { method: "POST", json: { ...def, ...patch } }))
        .status,
      400,
    );
  }
  const d = await h.create(def);
  const encoded = Buffer.from(clientId + ":" + secret).toString("base64");
  const token = (result: unknown) =>
    p.expect(
      "/oauth/token",
      (r) => {
        assert.equal(r.method, "GET");
        assert.equal(r.body.length, 0);
        assert.equal(r.headers.authorization, "Basic " + encoded);
        assert.equal(r.headers["content-type"], undefined);
        assert.deepEqual(
          [...r.url.searchParams],
          [
            ["grant_type", "client_credentials"],
            ["scope", "data"],
          ],
        );
      },
      { json: result },
    );
  const business = (value: string) =>
    p.expect("/v1/datasets/data-id", (r) => {
      assert.equal(r.headers.authorization, "Bearer " + value);
      assert.equal(r.url.search, "");
      assert.equal(r.method, "GET");
    });
  const read = (r: typeof h | typeof other) => r.native(name, "/data-id");
  const a = "synthetic-first-domo",
    b = "synthetic-next-domo";
  token({ token_type: "bearer", expires_in: 120, access_token: a, customer: role });
  business(a);
  business(a);
  assert.deepEqual(
    (await Promise.all([read(h), read(other)])).map((r) => r.status),
    [200, 200],
  );
  h.identity.clock.offsetMs += 121000;
  token({ token_type: "bearer", expires_in: 120, access_token: b, customer: role });
  business(b);
  assert.equal((await read(other)).status, 200);
  assert.equal(p.count("/oauth/token"), 2);
  h.identity.clock.offsetMs += 121000;
  token({ token_type: "bearer", access_token: "no-expiry-domo" });
  const bad = await read(h);
  assert.ok(bad.status >= 400);
  p.assertComplete();
  assert.equal(p.count("/v1/datasets/data-id"), 3);
  await h.assertSafe(
    [a, b, secret, encoded, "no-expiry-domo", role],
    [JSON.stringify(d), await bad.text()],
  );
});
