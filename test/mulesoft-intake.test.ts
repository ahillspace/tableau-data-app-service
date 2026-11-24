import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Authentication } from "../src/contracts/operator.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

test("MuleSoft documented token without expiry is cached until explicit Connect renews setup", {
  timeout: 20000,
}, async (t) => {
  const provider = await new IntakeProvider().start();
  t.after(() => provider.close());
  const h = await intakeHarness(provider);
  t.after(() => h.close());
  const template = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/mulesoft-exchange.json", import.meta.url),
      "utf8",
    ),
  );
  const auth = template.definition.authentication as Extract<
    Authentication,
    { method: "client_credentials" }
  >;
  await h.create(
    h.definition("mulesoft-fixture", {
      authentication: { ...auth, tokenEndpoint: `${provider.origin}/token` },
      secrets: { clientSecret: "synthetic-mulesoft-secret" },
    }),
  );
  provider.expect(
    "/token",
    (r) => {
      assert.equal(r.form.get("grant_type"), "client_credentials");
      assert.equal(r.form.get("client_id"), "YOUR_CLIENT_ID");
      assert.equal(r.form.get("client_secret"), "synthetic-mulesoft-secret");
      assert.equal(r.headers.authorization, undefined);
    },
    { json: { access_token: "synthetic-mulesoft-token", token_type: "bearer" } },
  );
  provider.expect("/native", (r) =>
    assert.equal(r.headers.authorization, "Bearer synthetic-mulesoft-token"),
  );
  assert.equal((await h.native("mulesoft-fixture")).status, 200);
  h.identity.clock.offsetMs += 70_000;
  provider.expect(
    "/native",
    (r) => assert.equal(r.headers.authorization, "Bearer synthetic-mulesoft-token"),
    { status: 401, json: { error: "expired" } },
  );
  assert.equal((await h.native("mulesoft-fixture")).status, 401);
  assert.equal(provider.count("/token"), 1, "No guessed lifetime or business replay on 401");
  const reconnect = await h.request("/v1/admin/definitions/mulesoft-fixture/connect", {
    method: "POST",
    json: {},
  });
  assert.equal(reconnect.status, 201);
  provider.expect("/token", () => {}, {
    json: { access_token: "synthetic-mulesoft-replacement", token_type: "bearer" },
  });
  provider.expect("/native", (r) =>
    assert.equal(r.headers.authorization, "Bearer synthetic-mulesoft-replacement"),
  );
  assert.equal((await h.native("mulesoft-fixture")).status, 200);
  assert.equal(provider.count("/token"), 2);
  provider.assertComplete();
  await h.assertSafe([
    "synthetic-mulesoft-secret",
    "synthetic-mulesoft-token",
    "synthetic-mulesoft-replacement",
  ]);
});
