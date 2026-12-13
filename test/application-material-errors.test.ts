import assert from "node:assert/strict";
import test from "node:test";
import type { ClientAuthentication } from "../src/contracts/operator.ts";
import {
  IntakeProvider,
  intakeHarness,
  signingKey,
  tokenResponse,
  verifyJwt,
} from "./support/intake-providers.ts";

for (const method of ["client_secret_basic", "client_secret_post", "private_key_jwt"] as const) {
  test(`missing ${method} application material reports credential-unavailable and recovers`, async (t) => {
    const provider = await new IntakeProvider().start();
    t.after(() => provider.close());
    const h = await intakeHarness(provider);
    t.after(() => h.close());
    const key = signingKey();
    const field = method === "private_key_jwt" ? "signingPrivateKey" : "clientSecret";
    const value = method === "private_key_jwt" ? key.privateKey : "synthetic-secret";
    const clientAuthentication: ClientAuthentication =
      method === "private_key_jwt"
        ? {
            method,
            clientId: "client",
            jwt: {
              algorithm: "RS256",
              issuer: "client",
              audience: provider.origin + "/token",
              ttlSeconds: 300,
            },
          }
        : { method, clientId: "client" };
    await h.create(
      h.definition("material", {
        authentication: {
          method: "client_credentials",
          tokenEndpoint: provider.origin + "/token",
          clientAuthentication,
          scopeParameter: { name: "scope", separator: " " },
          response: tokenResponse,
        },
        secrets: { [field]: value },
      }),
    );
    const write = async (value: string | null) =>
      h.request("/v1/admin/definitions/material/secrets", {
        method: "PUT",
        json: { expectedVersion: (await h.view("material")).version, secrets: { [field]: value } },
      });
    for (let i = 0; i < 2; i++) {
      assert.equal((await write(null)).status, 200);
      const count = provider.requests.length;
      const missing = await h.native("material");
      assert.equal(missing.status, 409, await missing.clone().text());
      const body = await missing.json();
      assert.equal(body.error.code, "credential-unavailable");
      assert.equal(body.error.upstream, "not-sent");
      assert.equal(provider.requests.length, count);
      assert.equal((await write(value)).status, 200);
      provider.expect(
        "/token",
        (r) => {
          if (method === "private_key_jwt")
            verifyJwt(r.form.get("client_assertion")!, {
              key: key.publicKey,
              algorithm: "RS256",
              issuer: "client",
              subject: "client",
              audience: provider.origin + "/token",
              ttl: 300,
              jti: true,
            });
          else if (method === "client_secret_post")
            assert.equal(r.form.get("client_secret"), value);
          else
            assert.equal(
              r.headers.authorization,
              "Basic " + Buffer.from("client:" + value).toString("base64"),
            );
        },
        { json: { access_token: "synthetic-token-" + i, expires_in: 3600 } },
      );
      provider.expect("/native", (r) =>
        assert.equal(r.headers.authorization, "Bearer synthetic-token-" + i),
      );
      assert.equal((await h.native("material")).status, 200);
    }
    provider.assertComplete();
  });
}
