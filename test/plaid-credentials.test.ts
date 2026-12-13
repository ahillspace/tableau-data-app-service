import assert from "node:assert/strict";
import test from "node:test";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

test("Plaid combines the currently sealed app and personal item credentials only at the three permitted reads", {
  timeout: 25000,
}, async (t) => {
  const origin = "https://sandbox.plaid.com",
    name = "plaid-report",
    clientId = "fixture-client-id";
  class Plaid extends IntakeProvider {
    override outbound() {
      const transport = super.outbound(),
        send = transport.request.bind(transport);
      transport.request = (url: URL, init: OutboundRequest) => {
        assert.equal(url.origin, origin);
        assert.equal(init.privateHosts, false);
        assert.deepEqual(
          init.headers.filter(([k]) => k === "host"),
          [["host", "sandbox.plaid.com"]],
        );
        return send(new URL(this.origin), {
          ...init,
          headers: init.headers.filter(([k]) => k !== "host"),
          privateHosts: true,
        });
      };
      return transport;
    }
  }
  const p = await new Plaid().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const firstSecret = "TestApplicationSecret",
    nextSecret = "TestRotatedApplication",
    firstItem = "access-sandbox-private-first",
    nextItem = "access-sandbox-private-next";
  const def = h.definition(name, {
    ownership: "personal",
    authentication: { method: "static" },
    credentialPlacement: { kind: "plaid-item", clientId },
    apiHosts: [origin],
    privateHosts: false,
  });
  for (const patch of [
    { apiHosts: ["https://sandbox.plaid.com/api"] },
    { apiHosts: ["https://production.plaid.com", origin] },
    { apiHosts: ["https://sandbox.plaid.com.other.invalid"] },
    { privateHosts: true },
    { scopes: ["transfers"] },
    { credentialPlacement: { kind: "plaid-item", clientId: "bad\nheader" } },
  ])
    assert.equal(
      (await h.request("/v1/admin/definitions", { method: "POST", json: { ...def, ...patch } }))
        .status,
      400,
    );
  const d = await h.create(def);
  assert.deepEqual(d.setup.missing, ["secrets.clientSecret"]);
  const missingOwner = await h.request(`/v1/native/${name}/accounts/get`, {
    bearer: h.app.bearer,
    method: "POST",
    json: {},
  });
  assert.equal(missingOwner.status, 403);
  assert.equal((await missingOwner.json()).error.code, "not-connected");

  const credential = (value: string) =>
    h.request("/v1/definitions/" + name + "/credential", {
      method: "PUT",
      bearer: h.app.bearer,
      json: { credential: { kind: "token", value } },
    });
  const secret = async (value: string | null) => {
    const version = (await h.view(name)).version;
    return other.request("/v1/admin/definitions/" + name + "/secrets", {
      method: "PUT",
      json: { expectedVersion: version, secrets: { clientSecret: value } },
    });
  };
  const read = (path: string, json: unknown = {}, method = "POST") =>
    other.request("/v1/native/" + name + path, {
      method,
      bearer: h.app.bearer,
      json,
      headers: {
        "plaid-secret": "spoofed",
        "plaid-client-id": "spoofed",
        "plaid-version": "spoofed",
        authorization: "Bearer wrong",
        cookie: "private=viewer",
      },
    });
  assert.equal((await credential("invalid\naccess")).status, 400);
  assert.equal((await secret("invalid\nsecret")).status, 400);
  assert.equal((await credential(firstItem)).status, 200);
  {
    const count = p.requests.length;
    const unavailable = await read("/accounts/get");
    assert.equal(unavailable.status, 409);
    const body = await unavailable.json();
    assert.equal(body.error.code, "credential-unavailable");
    assert.equal(body.error.upstream, "not-sent");
    assert.equal(p.requests.length, count);
  }
  const clientSet = await secret(firstSecret);
  assert.equal(clientSet.status, 200);
  const capture = (path: string, s: string, item: string, body: Record<string, unknown>) =>
    p.expect(
      path,
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.url.search, "");
        assert.equal(r.headers["plaid-version"], "2020-09-14");
        assert.equal(r.headers["plaid-client-id"], clientId);
        assert.equal(r.headers["plaid-secret"], s);
        assert.equal(r.headers.authorization, undefined);
        assert.equal(r.headers.cookie, undefined);
        assert.deepEqual(JSON.parse(r.body.toString()), { ...body, access_token: item });
      },
      { json: { request_id: "fixture-confirmation", accounts: [] } },
    );
  for (const path of [
    "/accounts/balance/get",
    "/transfer/create",
    "/item/remove",
    "/accounts/get?access_token=external",
  ]) {
    assert.equal((await read(path)).status, 400);
  }
  for (const json of [
    { access_token: "other" },
    { client_id: "other" },
    { secret: "other" },
    { user_token: "other" },
  ])
    assert.equal((await read("/accounts/get", json)).status, 400);
  assert.equal(
    (await read("/accounts/get", { options: { value: "x".repeat(65536) } })).status,
    413,
  );
  capture("/accounts/get", firstSecret, firstItem, {});
  assert.equal((await read("/accounts/get")).status, 200);
  assert.equal((await secret(nextSecret)).status, 200);
  assert.equal((await credential(nextItem)).status, 200);
  const delta = { count: 10, cursor: "opaque-one", options: { account_id: "fixed" } };
  capture("/transactions/sync", nextSecret, nextItem, delta);
  assert.equal((await read("/transactions/sync", delta)).status, 200);
  capture("/investments/holdings/get", nextSecret, nextItem, {});
  assert.equal((await read("/investments/holdings/get")).status, 200);
  assert.equal((await secret(null)).status, 200);
  {
    const count = p.requests.length;
    const unavailable = await read("/accounts/get");
    assert.equal(unavailable.status, 409);
    const body = await unavailable.json();
    assert.equal(body.error.code, "credential-unavailable");
    assert.equal(body.error.upstream, "not-sent");
    assert.equal(p.requests.length, count);
  }
  assert.equal((await secret(nextSecret)).status, 200);
  capture("/accounts/get", nextSecret, nextItem, {});
  assert.equal((await read("/accounts/get")).status, 200);
  p.assertComplete();
  assert.equal(p.requests.length, 4);
  await h.assertSafe(
    [firstSecret, nextSecret, firstItem, nextItem],
    [JSON.stringify(d), await clientSet.text()],
  );
});
