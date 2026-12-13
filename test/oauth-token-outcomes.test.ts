import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Authentication } from "../src/contracts/operator.ts";
import {
  deferred,
  type IntakeHarness,
  IntakeProvider,
  intakeHarness,
  tokenResponse,
} from "./support/intake-providers.ts";

async function fixture(t: TestContext) {
  const provider = await new IntakeProvider().start();
  let h: IntakeHarness | undefined;
  t.after(async () => {
    try {
      await h?.close();
    } finally {
      await provider.close();
    }
  });
  h = await intakeHarness(provider);
  return { provider, h };
}

function authorization(
  provider: IntakeProvider,
): Extract<Authentication, { method: "authorization_code" }> {
  return {
    method: "authorization_code",
    authorizationEndpoint: `${provider.origin}/authorize`,
    tokenEndpoint: `${provider.origin}/token`,
    clientAuthentication: { method: "none", clientId: "fixture-client" },
    pkce: "S256",
    scopeParameter: { name: "scope", separator: " " },
    response: tokenResponse,
  };
}

async function beginOAuth(h: IntakeHarness, id: string) {
  const started = await h.request(`/v1/admin/definitions/${id}/connect`, {
    method: "POST",
    json: {},
  });
  assert.equal(started.status, 201);
  const begun = await started.json();
  const redirect = await h.request(new URL(begun.url).pathname, { headers: { cookie: h.cookie } });
  assert.equal(redirect.status, 302);
  const url = new URL(redirect.headers.get("location") as string);
  const query = new URLSearchParams({
    state: url.searchParams.get("state") as string,
    code: "fixture-code",
  });
  return {
    transactionId: begun.transactionId as string,
    finish: () => h.request(`/v1/oauth/callback?${query}`, { headers: { cookie: h.cookie } }),
  };
}

for (const outcome of ["drop", "interrupted", "timeout", "malformed", "refused"] as const) {
  test(`OAuth callback records and reports ${outcome} token exchange outcome without replay`, async (t) => {
    const { provider, h } = await fixture(t);
    await h.create(h.definition("oauth", { authentication: authorization(provider) }));
    const flow = await beginOAuth(h, "oauth");
    const release = deferred();
    const expected = outcome === "refused" ? "exchange-failed" : "exchange-uncertain";
    provider.expect(
      "/token",
      (request) => {
        assert.equal(request.form.get("grant_type"), "authorization_code");
      },
      outcome === "drop"
        ? { drop: true }
        : outcome === "interrupted"
          ? { interruptBody: true }
          : outcome === "timeout"
            ? { wait: release.promise }
            : outcome === "refused"
              ? { status: 400, json: { error: "invalid_grant" } }
              : { body: "incomplete-json" },
    );
    const response = await flow.finish();
    release.resolve();
    assert.equal(response.status, 502);
    const page = await response.text();
    assert.match(page, new RegExp(`"status":"failed","code":"${expected}"`));
    const saved = await h.db
      .selectFrom("connect_transactions")
      .selectAll()
      .where("id", "=", flow.transactionId)
      .executeTakeFirstOrThrow();
    assert.equal(saved.status, "failed");
    assert.equal(saved.failure, expected);
    assert.equal(saved.pkce_verifier, null);
    assert.equal(saved.state_hash, null);
    assert.equal((await h.connections.listConnections({ definitionId: "oauth" })).length, 0);
    assert.equal((await flow.finish()).status, 400);
    assert.equal(provider.count("/token"), 1);
    provider.assertComplete();
  });
}
