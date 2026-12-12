import assert from "node:assert/strict";
import test from "node:test";
import { ConnectionService } from "../src/connections/service.ts";
import type { Authentication } from "../src/contracts/operator.ts";
import { Log } from "../src/platform/log.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { groupAdmission } from "./support/connections.ts";
import {
  IntakeProvider,
  intakeHarness,
  signingKey,
  verifyJwt,
} from "./support/intake-providers.ts";

const core = "https://example-org.my.salesforce.com",
  cloud = "https://example-org.c360a.salesforce.com";
const authOrigin = "https://example-tenant.auth.marketingcloudapis.com",
  rest = "https://example-tenant.rest.marketingcloudapis.com";
const response = {
  format: "json" as const,
  rules: { successStatuses: [200] },
  mapping: { accessToken: ["access_token"], expiresIn: ["expires_in"] },
};

class Salesforce extends IntakeProvider {
  override outbound() {
    const transport = super.outbound(),
      send = transport.request.bind(transport);
    transport.request = (url: URL, init: OutboundRequest) => {
      const target = init.rawTarget ?? url.pathname + url.search;
      const origin = target.startsWith("/services/")
        ? core
        : target === "/v2/token"
          ? authOrigin
          : target.startsWith("/api/")
            ? cloud
            : rest;
      assert.equal(url.origin, origin);
      assert.equal(init.privateHosts, false);
      assert.equal(url.search, "");
      const local = new URL(this.origin);
      local.pathname = url.pathname;
      return send(local, {
        ...init,
        headers: init.headers.filter(([key]) => key.toLowerCase() !== "host"),
        privateHosts: true,
      });
    };
    return transport;
  }
}

test("Marketing Cloud Engagement pins the returned REST tenant, numeric business unit and read scope across renewals", {
  timeout: 20000,
}, async (t) => {
  const p = await new Salesforce().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const secret = "synthetic-package-secret",
    name = "marketing-reports";
  const auth: Authentication = {
    method: "client_credentials",
    tokenRequestFormat: "sfmc-identity",
    tokenEndpoint: authOrigin + "/v2/token",
    clientAuthentication: { method: "client_secret_post", clientId: "package-id" },
    scopeParameter: { name: "scope", separator: " " },
    tokenParameters: { account_id: "83456789" },
    response,
  };
  const def = h.definition(name, {
    authentication: auth,
    scopes: ["data_extensions_read"],
    apiHosts: [rest],
    privateHosts: false,
    secrets: { clientSecret: secret },
  });
  for (const patch of [
    { scopes: ["data_extensions_write"] },
    { ownership: "personal" },
    { privateHosts: true },
    { apiHosts: ["https://other.rest.marketingcloudapis.com"] },
    { authentication: { ...auth, tokenParameters: { account_id: "1e7" } } },
    { authentication: { ...auth, tokenParameters: { account_id: "001", extra: "x" } } },
    { authentication: { ...auth, tokenEndpoint: authOrigin + "/v2/token?q=x" } },
  ])
    assert.equal(
      (await h.request("/v1/admin/definitions", { method: "POST", json: { ...def, ...patch } }))
        .status,
      400,
    );
  const d = await h.create(def);
  const a = "private-marketing-a",
    b = "private-marketing-b";
  const grant = (value: string, destination: string) =>
    p.expect(
      "/v2/token",
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.url.search, "");
        assert.ok(r.headers["content-type"]?.startsWith("application/json"));
        assert.deepEqual(JSON.parse(r.body.toString()), {
          account_id: 83456789,
          grant_type: "client_credentials",
          client_id: "package-id",
          client_secret: secret,
          scope: "data_extensions_read",
        });
      },
      {
        json: {
          access_token: value,
          token_type: "Bearer",
          expires_in: 120,
          rest_instance_url: destination,
          soap_instance_url: "https://irrelevant.example.invalid/",
        },
      },
    );
  const business = (value: string) =>
    p.expect("/data/v1/customobjectdata", (r) =>
      assert.equal(r.headers.authorization, "Bearer " + value),
    );
  const read = (r: typeof other) => r.native(name, "/data/v1/customobjectdata");
  grant(a, rest + "/");
  business(a);
  business(a);
  assert.deepEqual(
    (await Promise.all([read(h), read(other)])).map((x) => x.status),
    [200, 200],
  );
  h.identity.clock.offsetMs += 121000;
  grant(b, "https://outside.invalid/");
  const bad = await read(other);
  assert.ok(bad.status >= 400);
  assert.equal(p.count("/data/v1/customobjectdata"), 2);
  grant(b, rest);
  business(b);
  assert.equal((await read(h)).status, 200);
  p.assertComplete();
  await h.assertSafe([secret, a, b], [JSON.stringify(d), await bad.text()]);
});

test("Data 360 exchanges a verified Salesforce JWT on the saved core org, checks both returned tenants and shares only the final expiring token", {
  timeout: 25000,
}, async (t) => {
  const p = await new Salesforce().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const key = signingKey(),
    replacement = signingKey();
  let expected = key;
  const issuer = "private-consumer-id",
    subject = "private-service-user@example.invalid";
  const input = (privateKey: string) => ({ kind: "jwt" as const, issuer, subject, privateKey });
  const auth: Authentication = {
    method: "jwt_bearer",
    dataCloudExchange: { salesforceOrigin: core },
    tokenEndpoint: core + "/services/oauth2/token",
    clientAuthentication: { method: "none" },
    jwt: {
      algorithm: "RS256",
      issuer: { credential: "issuer" },
      subject: { credential: "subject" },
      audience: core,
      ttlSeconds: 120,
    },
    response,
  };
  const name = "data360",
    def = h.definition(name, {
      authentication: auth,
      privateHosts: false,
      apiHosts: [cloud + "/api/v1"],
      credential: input(key.privateKey),
    });
  for (const patch of [
    { apiHosts: ["https://outside.invalid/api/v1"] },
    { apiHosts: [cloud + "/api/v1", "https://other.c360a.salesforce.com/api/v2"] },
    { apiHosts: ["https://*.c360a.salesforce.com/api/v1"] },
    {
      authentication: {
        ...auth,
        tokenEndpoint: "https://other.my.salesforce.com/services/oauth2/token",
      },
    },
    { authentication: { ...auth, jwt: { ...auth.jwt, audience: "https://outside.invalid" } } },
    {
      authentication: {
        ...auth,
        clientAuthentication: { method: "client_secret_post", clientId: "x" },
      },
    },
    { scopes: ["unbound"] },
  ])
    assert.equal(
      (await h.request("/v1/admin/definitions", { method: "POST", json: { ...def, ...patch } }))
        .status,
      400,
    );
  const d = await h.create(def);
  const intermediate = "private-core-access",
    a = "private-data-cloud-a",
    b = "private-data-cloud-b";
  const coreGrant = (instance = core) =>
    p.expect(
      "/services/oauth2/token",
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.headers.authorization, undefined);
        assert.equal(r.form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(r.form.size, 2);
        verifyJwt(r.form.get("assertion")!, {
          key: expected.publicKey,
          algorithm: "RS256",
          issuer,
          subject,
          ttl: 120,
          audience: core,
          now: h.identity.clock.now(),
        });
      },
      {
        json: {
          access_token: intermediate,
          instance_url: instance,
          token_type: "Bearer",
          id: "https://tenant.invalid/private-user",
        },
      },
    );
  const exchange = (value: string, instance = cloud, expiry: number | null = 120) =>
    p.expect(
      "/services/a360/token",
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.headers.authorization, undefined);
        assert.equal(r.url.search, "");
        assert.deepEqual(Object.fromEntries(r.form), {
          grant_type: "urn:salesforce:grant-type:external:cdp",
          subject_token: intermediate,
          subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        });
      },
      {
        json: {
          access_token: value,
          token_type: "Bearer",
          instance_url: instance,
          ...(expiry === null ? {} : { expires_in: expiry }),
        },
      },
    );
  const resource = (value: string) =>
    p.expect("/api/v1/metadata", (r) => assert.equal(r.headers.authorization, "Bearer " + value));
  const read = (r: typeof other) => r.native(name, "/metadata");
  coreGrant();
  exchange(a);
  resource(a);
  resource(a);
  assert.deepEqual(
    (await Promise.all([read(h), read(other)])).map((r) => r.status),
    [200, 200],
  );
  assert.equal(p.count("/services/a360/token"), 1);
  h.identity.clock.offsetMs += 121000;
  coreGrant("https://elsewhere.my.salesforce.com");
  assert.ok((await read(other)).status >= 400);
  assert.equal(p.count("/services/a360/token"), 1);
  coreGrant();
  exchange(b, "https://another.c360a.salesforce.com");
  assert.ok((await read(other)).status >= 400);
  coreGrant();
  exchange(b, cloud, null);
  assert.ok((await read(h)).status >= 400);
  assert.equal(p.count("/api/v1/metadata"), 2);
  const rotation = await h.request("/v1/admin/definitions/data360/secrets", {
    method: "PUT",
    json: { expectedVersion: d.version, credential: input(replacement.privateKey) },
  });
  assert.equal(rotation.status, 200);
  expected = replacement;
  coreGrant();
  exchange(b, cloud + "/");
  resource(b);
  assert.equal((await read(other)).status, 200);
  p.assertComplete();
  await h.assertSafe(
    [issuer, subject, key.privateKey, replacement.privateKey, intermediate, a, b],
    [JSON.stringify(d), await rotation.text()],
  );

  // Expiry during the core request must never cause that request to run again.
  const owner = h.app.principal;
  const group = await groupAdmission(h.db, h.identity.clock, owner);
  const outbound = p.outbound();
  t.after(() => outbound.close());
  const send = outbound.request.bind(outbound);
  const connections = new ConnectionService({
    db: h.db,
    sealer: h.sealer,
    definitions: h.definitions,
    publicOrigin: "https://service.test",
    clock: h.identity.clock,
    admission: group.admission,
    log: new Log(() => {}),
    outbound,
  });
  for (const decision of ["allow", "deny", "offline"] as const) {
    await group.expire("allow");
    await group.admission.require(owner);
    outbound.request = async (url, init) => {
      const reply = await send(url, init);
      if (url.pathname === "/services/oauth2/token") await group.expire(decision);
      return reply;
    };
    coreGrant();
    if (decision === "allow") {
      exchange(a);
      await connections.checkout(owner, name);
    } else {
      await assert.rejects(connections.checkout(owner, name), {
        code: decision === "deny" ? "admission-denied" : "admission-unavailable",
      });
    }
    p.assertComplete();
  }
});
