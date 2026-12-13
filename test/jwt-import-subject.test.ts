import assert from "node:assert/strict";
import test from "node:test";
import { IntakeProvider, intakeHarness, signingKey } from "./support/intake-providers.ts";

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
