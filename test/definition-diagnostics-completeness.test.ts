import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

function definition(siteId: string, id: string) {
  return {
    id,
    displayName: id,
    ownership: "shared",
    audience: [siteId],
    apiHosts: ["https://provider.example"],
    authentication: { method: "static" },
  };
}
async function fields(response: Response) {
  assert.equal(response.status, 400, await response.clone().text());
  const body = await response.json();
  assert.equal(body.error.code, "invalid-request");
  return body.error.fields as { path: string; rule: string }[];
}

test("invalid binding entries preserve independent sibling contract checks", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const base = definition(f.siteId, "sibling-bindings");
  const created = await f.call("/v1/admin/definitions", { body: base });
  assert.equal(created.status, 201);
  const before = (await created.json()).definition;
  const operations = {
    "missing.operation": { enabled: true, contractMajor: 1, options: {} },
    "another.operation": { enabled: "true", contractMajor: 1, options: {} },
  };
  for (const method of ["POST", "PATCH"]) {
    const response = await f.call(
      method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/sibling-bindings",
      {
        method,
        body:
          method === "POST"
            ? { ...base, id: "rejected-bindings", operations }
            : { operations, expectedVersion: before.version },
      },
    );
    assert.deepEqual(
      (await fields(response)).sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: "operations.another.operation.enabled", rule: "type:boolean" },
        {
          path: "operations.missing.operation.contractMajor",
          rule: "installed-operation-contract",
        },
      ],
    );
    assert.deepEqual(
      (await (await f.call("/v1/admin/definitions/sibling-bindings")).json()).definition,
      before,
    );
  }
});

test("JWT credential checks collect key, ID and subject errors for shared and personal input", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "app-store-connect")!.definition,
  );
  assert.ok(template.authentication?.method === "signed_jwt_direct");
  template.authentication.jwt.subject = { credential: "subject" };
  const key = signingKey("ES256");
  for (const ownership of ["shared", "personal"]) {
    const id = `jwt-errors-${ownership}`;
    const created = await f.call("/v1/admin/definitions", {
      body: { ...template, id, ownership, audience: [f.siteId] },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const write = (credential: unknown) =>
      ownership === "personal"
        ? f.call(`/v1/definitions/${id}/credential`, {
            method: "PUT",
            bearer: f.app.bearer,
            body: { credential },
          })
        : f.call(`/v1/admin/definitions/${id}/secrets`, {
            method: "PUT",
            body: { expectedVersion: 1, credential },
          });
    const before = await f.db.selectFrom("connections").selectAll().execute();
    const input = {
      kind: "jwt",
      privateKey: "synthetic-malformed-key",
      issuer: "synthetic-issuer",
    };
    if (ownership === "personal") {
      const rejectedOperator = await fields(
        await f.call(`/v1/admin/definitions/${id}/secrets`, {
          method: "PUT",
          body: { expectedVersion: 1, credential: input },
        }),
      );
      assert.deepEqual(rejectedOperator, [
        { path: "credential", rule: "shared-credential-only" },
        { path: "privateKey", rule: "supported-signing-key" },
        { path: "credential.keyId", rule: "required" },
        { path: "credential.subject", rule: "required" },
      ]);
    }
    assert.deepEqual(await fields(await write(input)), [
      { path: "privateKey", rule: "supported-signing-key" },
      { path: "credential.keyId", rule: "required" },
      { path: "credential.subject", rule: "required" },
    ]);
    assert.deepEqual(
      await fields(await write({ ...input, privateKey: key.privateKey, subject: "subject" })),
      [{ path: "credential.keyId", rule: "required" }],
    );
    assert.deepEqual(await fields(await write({ ...input, keyId: "key-id", subject: "subject" })), [
      { path: "privateKey", rule: "supported-signing-key" },
    ]);
    assert.deepEqual(await f.db.selectFrom("connections").selectAll().execute(), before);
    const accepted = await write({
      ...input,
      privateKey: key.privateKey,
      keyId: "key-id",
      subject: "subject",
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
  }
});

test("protocol checks remain independent of ownership, host and scope errors", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = templates.find((entry) => entry.id === "app-store-connect")!.definition;
  const base = {
    ...template,
    id: "import-errors",
    ownership: "shared",
    audience: [f.siteId],
    credentialImport: {
      format: "json",
      fields: { privateKey: ["privateKey"], issuer: ["issuer"] },
    },
  };
  for (const [invalid, path] of [
    [{ ownership: "team" }, "ownership"],
    [{ apiHosts: ["http://invalid.example"] }, "apiHosts.0"],
    [{ scopes: [""] }, "scopes.0"],
  ] as const) {
    const result = await fields(
      await f.call("/v1/admin/definitions", { body: { ...base, ...invalid } }),
    );
    assert.deepEqual(
      [...new Set(result.map((field) => field.path))].sort(),
      ["credentialImport.fields.keyId", path].sort(),
    );
    assert.equal(new Set(result.map((field) => `${field.path}:${field.rule}`)).size, result.length);
  }
  const meta = await fields(
    await f.call("/v1/admin/definitions", {
      body: {
        ...definition(f.siteId, "meta-errors"),
        ownership: "team",
        credentialPlacement: { kind: "meta-app-secret-proof" },
        apiHosts: ["https://graph.facebook.com"],
      },
    }),
  );
  assert.deepEqual(meta.map((field) => field.path).sort(), ["apiHosts", "ownership"]);
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
});

test("operator credential eligibility rejects either known disqualifier independently", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  for (const [ownership, authentication, expected] of [
    ["personal", { method: "unknown" }, ["authentication.method", "credential"]],
    ["team", { method: "none" }, ["ownership", "credential"]],
    ["shared", { method: "unknown" }, ["authentication.method"]],
  ] as const) {
    const result = await fields(
      await f.call("/v1/admin/definitions", {
        body: {
          ...definition(f.siteId, "eligibility"),
          ownership,
          authentication,
          credential: { kind: "token", value: "synthetic-token" },
        },
      }),
    );
    assert.deepEqual(result.map((field) => field.path).sort(), [...expected].sort());
  }
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
});
