import assert from "node:assert/strict";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import {
  IntakeProvider,
  intakeHarness,
  signingKey,
  verifyJwt,
} from "./support/intake-providers.ts";

for (const method of ["jwt_bearer", "signed_jwt_exchange", "signed_jwt_direct"] as const) {
  test(`JWT ${method} import mapping is satisfiable before create or redefinition`, async (t) => {
    const provider = await new IntakeProvider().start();
    t.after(() => provider.close());
    const h = await intakeHarness(provider);
    t.after(() => h.close());
    const key = signingKey();
    const jwt = {
      algorithm: "RS256" as const,
      issuer: { credential: "issuer" as const },
      subject: { credential: "subject" as const },
      audience: provider.origin,
      ttlSeconds: 300,
    };
    const exchange = {
      tokenEndpoint: provider.origin + "/token",
      response: {
        format: "json" as const,
        rules: { successStatuses: [200] },
        mapping: { accessToken: ["access_token"], expiresAt: ["expires_at"] },
      },
    };
    const authentication =
      method === "signed_jwt_direct"
        ? { method, jwt }
        : method === "signed_jwt_exchange"
          ? { method, jwt, ...exchange }
          : { method, jwt, ...exchange, clientAuthentication: { method: "none" as const } };
    const base = h.definition("subject-import", {
      authentication,
      credentialImport: {
        format: "json",
        fields: { privateKey: ["privateKey"], issuer: ["issuer"] },
      },
    });
    const rejected = await h.request("/v1/admin/definitions", { method: "POST", json: base });
    assert.equal(rejected.status, 400, await rejected.clone().text());
    assert.deepEqual((await rejected.json()).error.fields, [
      { path: "credentialImport.fields.subject", rule: "required" },
    ]);
    assert.equal(
      await h.db
        .selectFrom("definitions")
        .select("id")
        .where("id", "=", base.id)
        .executeTakeFirst(),
      undefined,
    );
    const valid = structuredClone(base);
    valid.credentialImport!.fields.subject = ["subject"];
    const view = await h.create(valid);
    const redefine = await h.request("/v1/admin/definitions/subject-import", {
      method: "PUT",
      json: { ...base, expectedVersion: view.version },
    });
    assert.equal(redefine.status, 400, await redefine.clone().text());
    assert.deepEqual((await redefine.json()).error.fields, [
      { path: "credentialImport.fields.subject", rule: "required" },
    ]);
    assert.deepEqual(await h.view(base.id), view);
    const credential = { privateKey: key.privateKey, issuer: "issuer", subject: "subject" };
    const saved = await h.request("/v1/admin/definitions/subject-import/secrets", {
      method: "PUT",
      json: {
        expectedVersion: view.version,
        credential: { kind: "import", value: JSON.stringify(credential) },
      },
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    for (const subject of [undefined, "literal", { credential: "issuer" as const }]) {
      const control = structuredClone(base);
      control.id =
        "control-" + (typeof subject === "string" ? "literal" : subject ? "issuer" : "omitted");
      if (!("jwt" in control.authentication)) throw new Error("JWT fixture");
      if (subject === undefined) delete control.authentication.jwt.subject;
      else control.authentication.jwt.subject = subject;
      await h.create(control);
      const accepted = await h.request(`/v1/admin/definitions/${control.id}/secrets`, {
        method: "PUT",
        json: {
          expectedVersion: 1,
          credential: { kind: "import", value: JSON.stringify(credential) },
        },
      });
      assert.equal(accepted.status, 200, await accepted.clone().text());
    }
    assert.equal(provider.requests.length, 0);
  });
}

test("legacy JWT import mappings preserve disablement and direct credential changes", async (t) => {
  const provider = await new IntakeProvider().start();
  t.after(() => provider.close());
  const h = await intakeHarness(provider);
  t.after(() => h.close());
  const key = signingKey();
  const credential = {
    kind: "jwt" as const,
    privateKey: key.privateKey,
    issuer: "legacy-issuer",
    subject: "first-subject",
  };
  const created = await h.create(
    h.definition("legacy-import", {
      authentication: {
        method: "signed_jwt_direct",
        jwt: {
          algorithm: "RS256",
          issuer: { credential: "issuer" },
          subject: { credential: "subject" },
          audience: provider.origin,
          ttlSeconds: 300,
        },
      },
      credentialImport: {
        format: "json",
        fields: { issuer: ["issuer"], privateKey: ["privateKey"], subject: ["subject"] },
      },
      credential,
    }),
  );
  // Reproduce the configuration accepted before required subject mapping validation.
  const row = await h.db
    .selectFrom("definitions")
    .select("configuration")
    .where("id", "=", created.id)
    .executeTakeFirstOrThrow();
  const configuration = structuredClone(row.configuration);
  delete configuration.credentialImport!.fields.subject;
  await h.db
    .updateTable("definitions")
    .set({ configuration: JSON.stringify(configuration) })
    .where("id", "=", created.id)
    .execute();
  const mutate = async (path: string, json: Record<string, unknown>, method = "PUT") =>
    h.request(`/v1/admin/definitions/${created.id}${path}`, {
      method,
      json: { expectedVersion: (await h.view(created.id)).version, ...json },
    });
  const before = await h.db
    .selectFrom("connections")
    .selectAll()
    .where("definition_id", "=", created.id)
    .execute();
  const disabled = await mutate("", { enabled: false }, "PATCH");
  assert.equal(disabled.status, 200, await disabled.clone().text());
  assert.equal((await h.view(created.id)).enabled, false);
  assert.deepEqual(
    await h.db
      .selectFrom("connections")
      .selectAll()
      .where("definition_id", "=", created.id)
      .execute(),
    before,
  );
  assert.equal((await mutate("", { enabled: true }, "PATCH")).status, 200);
  assert.equal(
    (await mutate("/secrets", { credential: { ...credential, subject: "rotated-subject" } }))
      .status,
    200,
  );
  provider.expect("/native", (request) => {
    verifyJwt(request.headers.authorization!.slice("Bearer ".length), {
      key: key.publicKey,
      algorithm: "RS256",
      issuer: "legacy-issuer",
      subject: "rotated-subject",
      audience: provider.origin,
      ttl: 300,
    });
  });
  assert.equal((await h.native(created.id)).status, 200);
  const working = await h.view(created.id);
  for (const input of [
    { ...credential, subject: undefined },
    { kind: "import", value: JSON.stringify(credential) },
  ]) {
    const rejected = await mutate("/secrets", { credential: input });
    assert.equal(rejected.status, 400, await rejected.clone().text());
    assert.deepEqual((await rejected.json()).error.fields, [
      { path: "credential.subject", rule: "required" },
    ]);
    assert.deepEqual(await h.view(created.id), working);
  }
  const invalid = await mutate("", { enabled: "false" }, "PATCH");
  assert.equal(invalid.status, 400);
  const immutable = await mutate("", { authentication: configuration.authentication }, "PATCH");
  assert.equal(immutable.status, 400);
  assert.ok(
    (await immutable.json()).error.fields.some(
      (field: { path: string; rule: string }) =>
        field.path === "authentication" && field.rule === "requires-redefine",
    ),
  );
  assert.equal((await mutate("/secrets", { credential: null })).status, 200);
  const cleared = await h.view(created.id);
  assert.equal(cleared.credential.set, false);
  assert.equal(cleared.generation, created.generation);
  assert.equal((await mutate("/secrets", { credential })).status, 200);
  const restored = await h.view(created.id);
  assert.equal(restored.generation, created.generation);
  assert.equal(restored.connectionCounts.connected, 1);
  assert.deepEqual(restored.credentialImport, configuration.credentialImport);
  provider.assertComplete();
});

test("catalog JWT imports still require a selector for a credential subject", () => {
  const template = {
    id: "subject-import",
    name: "Subject import",
    description: "JWT subject import",
    definition: {
      apiHosts: ["https://provider.example"],
      scopes: [],
      enabled: true,
      privateHosts: false,
      authentication: {
        method: "signed_jwt_direct",
        jwt: {
          algorithm: "RS256",
          issuer: { credential: "issuer" },
          subject: { credential: "subject" },
          audience: "https://provider.example",
          ttlSeconds: 300,
        },
      },
      credentialPlacement: { kind: "bearer" },
      credentialImport: {
        format: "json",
        fields: { issuer: ["issuer"], privateKey: ["privateKey"] },
      },
    },
  };
  assert.throws(() => loadCatalog([template]), /Invalid catalog template: subject-import/);
  const valid = {
    ...template,
    definition: {
      ...template.definition,
      credentialImport: {
        format: "json",
        fields: { ...template.definition.credentialImport.fields, subject: ["subject"] },
      },
    },
  };
  assert.doesNotThrow(() => loadCatalog([valid]));
});
