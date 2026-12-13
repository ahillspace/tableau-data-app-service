import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";

import { createJwt, normalizeCredential } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import {
  IntakeProvider,
  intakeHarness,
  signingKey,
  verifyJwt,
} from "./support/intake-providers.ts";

const template = templates.find((entry) => entry.id === "app-store-connect")!;

test("App Store Connect setup requires its key ID and preserves a working credential", async (t) => {
  const provider = await new IntakeProvider().start();
  t.after(() => provider.close());
  const h = await intakeHarness(provider);
  t.after(() => h.close());
  const key = signingKey("ES256");
  const input = { kind: "jwt" as const, privateKey: key.privateKey, issuer: "team-issuer" };
  const view = await h.create(h.definition("apple-key", { ...template.definition }));
  const write = async (credential: unknown) =>
    h.request("/v1/admin/definitions/apple-key/secrets", {
      method: "PUT",
      json: { expectedVersion: (await h.view("apple-key")).version, credential },
    });
  for (const replacing of [false, true]) {
    if (replacing) assert.equal((await write({ ...input, keyId: "team-key" })).status, 200);
    const before = await h.view("apple-key");
    const rows = await h.db
      .selectFrom("connections")
      .selectAll()
      .where("definition_id", "=", "apple-key")
      .execute();
    const rejected = await write(input);
    assert.equal(rejected.status, 400, await rejected.clone().text());
    assert.deepEqual((await rejected.json()).error.fields, [
      { path: "credential.keyId", rule: "required" },
    ]);
    assert.deepEqual(await h.view("apple-key"), before);
    assert.deepEqual(
      await h.db
        .selectFrom("connections")
        .selectAll()
        .where("definition_id", "=", "apple-key")
        .execute(),
      rows,
    );
  }
  const definition = { ...view, secretGeneration: 0 } as ConnectionDefinition;
  const credential = normalizeCredential(definition, { ...input, keyId: "team-key" });
  assert.equal(credential.kind, "jwt");
  if (credential.kind !== "jwt" || definition.authentication.method !== "signed_jwt_direct")
    throw new Error("JWT fixture");
  const jwt = definition.authentication.jwt;
  const now = new Date();
  verifyJwt(createJwt(jwt, key.privateKey, credential, [], undefined, now), {
    key: key.publicKey,
    algorithm: "ES256",
    keyId: "team-key",
    issuer: "team-issuer",
    audience: "appstoreconnect-v1",
    ttl: 600,
  });
  assert.throws(() => createJwt(jwt, key.privateKey, input, [], undefined, now), {
    code: "credential-incomplete",
  });
  for (const keyId of [undefined, "literal-key", { credential: "keyId" as const }]) {
    const control = structuredClone(definition);
    if (control.authentication.method !== "signed_jwt_direct") throw new Error("JWT fixture");
    if (keyId === undefined) delete control.authentication.jwt.keyId;
    else control.authentication.jwt.keyId = keyId;
    assert.equal(normalizeCredential(control, input).kind, "jwt");
    const token = createJwt(control.authentication.jwt, key.privateKey, input, [], undefined, now);
    assert.equal(
      JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).kid,
      typeof keyId === "string" ? keyId : undefined,
    );
  }
  assert.equal(provider.requests.length, 0);
});
