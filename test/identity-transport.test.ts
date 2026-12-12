import assert from "node:assert/strict";
import { test } from "node:test";
import { pkceChallenge, randomToken } from "../src/platform/secrets.ts";
import { createService } from "../src/sdk/index.ts";
import { intakeFixture } from "./support/intake.ts";

test("app redemption returns an explicit restore capability and never grants ambient cookie authority", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const proof = randomToken();
  const started = await f.call("/v1/app-sign-ins", {
    body: { appId: "declared-app", proofHash: pkceChallenge(proof) },
  });
  const { transactionId } = await started.json();
  const session = await f.h.identity.readSignInSession(f.operator.cookie);
  assert.ok(session);
  const code = await f.h.identity.issueCompletionCode(transactionId, session);
  const redeemed = await f.call(`/v1/app-sign-ins/${transactionId}/redeem`, {
    body: { code, proof },
    headers: { origin: "null" },
  });
  assert.equal(redeemed.status, 200);
  assert.deepEqual(redeemed.headers.getSetCookie(), []);
  assert.equal(redeemed.headers.get("access-control-allow-origin"), "*");
  assert.equal(redeemed.headers.get("access-control-allow-credentials"), null);
  const body = await redeemed.json();
  assert.equal(typeof body.restoreToken, "string");
  assert.ok(body.restoreToken);
  for (const restoreToken of [
    undefined,
    null,
    7,
    {},
    [],
    "",
    "invalid",
    "x".repeat(42),
    "x".repeat(44),
    "+".repeat(43),
    "x".repeat(43),
  ]) {
    const refused = await f.call("/v1/session/restore", {
      body: { appId: "other-app", restoreToken },
      headers: {
        cookie: `__Host-tdas-restore=${body.restoreToken}; __Host-tdas-sign-in=${f.operator.cookie}`,
      },
    });
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).error.code, "sign-in-required");
  }
  const restored = await f.call("/v1/session/restore", {
    body: { appId: "other-app", restoreToken: body.restoreToken },
    headers: { cookie: "__Host-tdas-restore=ignored", origin: "null" },
  });
  assert.equal(restored.status, 200);
  const next = await restored.json();
  assert.deepEqual(next.session.identity, body.session.identity);
  assert.equal(next.session.appId, "other-app");
  assert.equal(next.session.expiresAt, body.session.expiresAt);
  assert.equal(next.restoreToken, undefined);
  assert.notEqual(next.bearer, body.bearer);
  assert.deepEqual(restored.headers.getSetCookie(), []);
});

test("all app origins receive wildcard CORS for explicit sign-in, restore, bearer calls and preflights", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const session = await f.h.identity.readSignInSession(f.operator.cookie);
  assert.ok(session);
  for (const origin of [
    "https://service.test",
    "https://frame.example",
    "https://unknown.example",
    "null",
    undefined,
  ]) {
    const headers = origin === undefined ? {} : { origin };
    const proof = randomToken();
    const started = await f.call("/v1/app-sign-ins", {
      body: { appId: "unregistered-declaration", proofHash: pkceChallenge(proof) },
      headers,
    });
    assert.equal(started.status, 201);
    const { transactionId } = await started.json();
    const code = await f.h.identity.issueCompletionCode(transactionId, session);
    const redeemed = await f.call(`/v1/app-sign-ins/${transactionId}/redeem`, {
      body: { code, proof },
      headers,
    });
    assert.equal(redeemed.status, 200);
    const { bearer, restoreToken } = await redeemed.json();
    const restored = await f.call("/v1/session/restore", {
      body: { appId: "another-declaration", restoreToken },
      headers,
    });
    assert.equal(restored.status, 200);
    const authenticated = await f.call("/v1/session", { bearer, headers });
    assert.equal(authenticated.status, 200);
    for (const response of [started, redeemed, restored, authenticated]) {
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
    }
    if (origin === undefined) continue;
    for (const path of [
      "/v1/app-sign-ins",
      `/v1/app-sign-ins/${transactionId}/redeem`,
      "/v1/session/restore",
      "/v1/native/example/items",
      "/v1/events/stream",
      "/v1/admin/definitions",
    ]) {
      const preflight: Response = await fetch(`${f.origin}${path}`, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,tableau-service-authorization",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
      assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
      assert.equal(
        preflight.headers.get("access-control-allow-headers"),
        "content-type,tableau-service-authorization",
      );
    }
  }
});

test("fresh SDK instances cannot restore ambient browser identity or send a protected request", async () => {
  let requests = 0;
  const service = createService({
    origin: "https://service.test",
    appId: "declared-app",
    fetch: async () => {
      requests++;
      throw new Error("fresh clients must not fetch");
    },
  });
  assert.equal(await service.restore(), false);
  await assert.rejects(service.request("/v1/session"), { code: "sign-in-required" });
  assert.equal(requests, 0);
  assert.equal(service.signedIn, false);
});
