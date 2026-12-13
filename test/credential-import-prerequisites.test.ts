import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

async function rejected(response: Response, paths: readonly string[]) {
  assert.equal(response.status, 400, await response.clone().text());
  const fields = (await response.json()).error.fields as { path: string; rule: string }[];
  assert.deepEqual([...new Set(fields.map((field) => field.path))].sort(), [...paths].sort());
  assert.equal(new Set(fields.map((field) => `${field.path}:${field.rule}`)).size, fields.length);
}

test("import selector availability distinguishes configuration and input errors", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "app-store-connect")!.definition,
  );
  assert.ok(template.authentication?.method === "signed_jwt_direct");
  template.authentication.jwt.subject = { credential: "subject" };
  const key = signingKey("ES256");
  const data = {
    kind: "jwt",
    privateKey: key.privateKey,
    issuer: "issuer",
    keyId: "key",
    subject: "subject",
  };
  const selectors = {
    privateKey: ["privateKey"],
    issuer: ["issuer"],
    keyId: ["keyId"],
    subject: ["subject"],
  };
  const definition = {
    ...template,
    id: "import-availability",
    ownership: "shared",
    audience: [f.siteId],
    credentialImport: { format: "json", fields: selectors },
  };
  const created = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: data },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const before = (await created.json()).definition;
  const rows = async () => ({
    definitions: await f.db.selectFrom("definitions").selectAll().execute(),
    connections: await f.db.selectFrom("connections").selectAll().execute(),
  });
  const stored = await rows();
  const imported = (value: unknown) => ({ kind: "import", value: JSON.stringify(value) });
  const cases = [
    {
      name: "omitted key selector",
      fields: { ...selectors, keyId: undefined },
      credential: imported(data),
      paths: ["credentialImport.fields.keyId"],
    },
    {
      name: "omitted subject selector",
      fields: { ...selectors, subject: undefined },
      credential: imported(data),
      paths: ["credentialImport.fields.subject"],
    },
    {
      name: "omitted both selectors",
      fields: { privateKey: selectors.privateKey, issuer: selectors.issuer },
      credential: imported(data),
      paths: ["credentialImport.fields.subject", "credentialImport.fields.keyId"],
    },
    {
      name: "invalid key selector",
      fields: { ...selectors, keyId: 17 },
      credential: imported(data),
      paths: ["credentialImport.fields.keyId"],
    },
    {
      name: "invalid subject selector",
      fields: { ...selectors, subject: [] },
      credential: imported(data),
      paths: ["credentialImport.fields.subject"],
    },
    {
      name: "configured missing key value",
      fields: { ...selectors, keyId: ["absent"] },
      credential: imported(data),
      paths: ["credential.keyId"],
    },
    {
      name: "configured missing subject value",
      fields: { ...selectors, subject: ["absent"] },
      credential: imported(data),
      paths: ["credential.subject"],
    },
    {
      name: "missing key data",
      fields: selectors,
      credential: imported({ ...data, keyId: undefined }),
      paths: ["credential.keyId"],
    },
    {
      name: "invalid key data",
      fields: selectors,
      credential: imported({ ...data, keyId: 17 }),
      paths: ["credential"],
    },
    {
      name: "invalid subject data",
      fields: selectors,
      credential: imported({ ...data, subject: 17 }),
      paths: ["credential"],
    },
    {
      name: "direct invalid subject data",
      fields: selectors,
      credential: { ...data, subject: 17 },
      paths: ["credential.subject"],
    },
    {
      name: "per-field availability",
      fields: { ...selectors, keyId: undefined },
      credential: imported({ ...data, subject: undefined }),
      paths: ["credentialImport.fields.keyId", "credential.subject"],
    },
    {
      name: "direct data remains independent",
      fields: { ...selectors, keyId: undefined },
      credential: { ...data, keyId: undefined },
      paths: ["credentialImport.fields.keyId", "credential.keyId"],
    },
    {
      name: "invalid selector keeps valid sibling checks",
      fields: { ...selectors, keyId: 17 },
      credential: imported({ ...data, privateKey: "malformed-key" }),
      paths: ["credentialImport.fields.keyId", "privateKey"],
    },
    {
      name: "omitted issuer selector",
      fields: { ...selectors, issuer: undefined },
      credential: imported(data),
      paths: ["credentialImport.fields.issuer"],
    },
    {
      name: "omitted issuer keeps key check",
      fields: { ...selectors, issuer: undefined },
      credential: imported({ ...data, privateKey: "malformed-key" }),
      paths: ["credentialImport.fields.issuer", "privateKey"],
    },
    {
      name: "omitted private key selector",
      fields: { ...selectors, privateKey: undefined },
      credential: imported(data),
      paths: ["credentialImport.fields.privateKey"],
    },
    {
      name: "configured missing required input",
      fields: selectors,
      credential: imported({ ...data, privateKey: undefined }),
      paths: ["credential"],
    },
  ];
  for (const method of ["POST", "PUT"])
    for (const item of cases)
      await t.test(`${method} ${item.name}`, async () => {
        const response = await f.call(
          method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/import-availability",
          {
            method,
            body: {
              ...definition,
              id: method === "POST" ? "rejected-import" : definition.id,
              expectedVersion: method === "POST" ? undefined : before.version,
              credentialImport: { format: "json", fields: item.fields },
              credential: item.credential,
            },
          },
        );
        await rejected(response, item.paths);
        assert.deepEqual(await rows(), stored);
      });
  for (const method of ["POST", "PUT"]) {
    const response = await f.call(
      method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/import-availability",
      {
        method,
        body: {
          ...definition,
          id: method === "POST" ? "corrected-import" : definition.id,
          expectedVersion: method === "POST" ? undefined : before.version,
          credential: imported(data),
        },
      },
    );
    assert.equal(response.status, method === "POST" ? 201 : 200, await response.clone().text());
  }
});

test("known JWT prerequisites are shared across invalid endpoints and credential input", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const send = f.h.outbound.request.bind(f.h.outbound);
  let providerCalls = 0;
  t.mock.method(f.h.outbound, "request", async (...args: Parameters<typeof send>) => {
    if (args[0].hostname.endsWith("salesforce.com")) {
      providerCalls++;
      throw new Error("Unexpected provider request");
    }
    return send(...args);
  });
  const template = structuredClone(
    templates.find((entry) => entry.id === "salesforce-data360")!.definition,
  );
  assert.ok(template.authentication?.method === "jwt_bearer");
  const key = signingKey();
  const data = { kind: "jwt", privateKey: key.privateKey, issuer: "issuer", subject: "subject" };
  const definition = {
    ...template,
    id: "shared-prerequisites",
    ownership: "shared",
    audience: [f.siteId],
  };
  const created = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: data },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const before = (await created.json()).definition;
  const rows = async () => ({
    definitions: await f.db.selectFrom("definitions").selectAll().execute(),
    connections: await f.db.selectFrom("connections").selectAll().execute(),
  });
  const stored = await rows();
  const badEndpoint = { ...template.authentication, tokenEndpoint: "http://invalid.example" };
  const mapping = {
    format: "json",
    fields: { privateKey: ["privateKey"], issuer: ["issuer"], subject: ["subject"] },
  };
  const cases = [
    {
      name: "key and subject",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint", "privateKey", "credential.subject"],
    },
    {
      name: "subject",
      credential: { ...data, subject: undefined },
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint", "credential.subject"],
    },
    {
      name: "key",
      credential: { ...data, privateKey: "malformed-key" },
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint", "privateKey"],
    },
    {
      name: "endpoint alone",
      credential: data,
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint"],
    },
    {
      name: "key shape",
      credential: { ...data, privateKey: "", subject: undefined },
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint", "credential.privateKey", "credential.subject"],
    },
    {
      name: "issuer shape",
      credential: { ...data, issuer: "", privateKey: "malformed-key", subject: undefined },
      authentication: badEndpoint,
      paths: [
        "authentication.tokenEndpoint",
        "credential.issuer",
        "privateKey",
        "credential.subject",
      ],
    },
    {
      name: "wrong credential kind",
      credential: { kind: "basic", username: "user", password: "password" },
      authentication: badEndpoint,
      paths: ["authentication.tokenEndpoint", "credential.kind"],
    },
    {
      name: "unusable method",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, method: "unknown" },
      paths: ["authentication.method"],
    },
    {
      name: "unusable claims",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, jwt: { ...badEndpoint.jwt, algorithm: "invalid" } },
      paths: ["authentication.tokenEndpoint", "authentication.jwt.algorithm"],
    },
    {
      name: "omitted claims",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, jwt: undefined },
      paths: ["authentication.tokenEndpoint", "authentication.jwt"],
    },
    {
      name: "invalid subject claim",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, jwt: { ...badEndpoint.jwt, subject: 17 } },
      paths: ["authentication.tokenEndpoint", "authentication.jwt.subject"],
    },
    {
      name: "omitted optional subject claim",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, jwt: { ...badEndpoint.jwt, subject: undefined } },
      paths: ["authentication.tokenEndpoint", "privateKey"],
    },
    {
      name: "literal subject claim",
      credential: { ...data, privateKey: "malformed-key", subject: undefined },
      authentication: { ...badEndpoint, jwt: { ...badEndpoint.jwt, subject: "fixed-subject" } },
      paths: ["authentication.tokenEndpoint", "privateKey"],
    },
  ];
  for (const method of ["POST", "PUT"])
    for (const item of cases)
      await t.test(`${method} ${item.name}`, async () => {
        const response = await f.call(
          method === "POST"
            ? "/v1/admin/definitions"
            : "/v1/admin/definitions/shared-prerequisites",
          {
            method,
            body: {
              ...definition,
              id: method === "POST" ? "rejected-prerequisites" : definition.id,
              expectedVersion: method === "POST" ? undefined : before.version,
              authentication: item.authentication,
              credential: item.credential,
            },
          },
        );
        await rejected(response, item.paths);
        assert.deepEqual(await rows(), stored);
      });
  for (const method of ["POST", "PUT"])
    for (const item of cases) {
      if (item.credential.kind !== "jwt") continue;
      await t.test(`${method} imported ${item.name}`, async () => {
        const response = await f.call(
          method === "POST"
            ? "/v1/admin/definitions"
            : "/v1/admin/definitions/shared-prerequisites",
          {
            method,
            body: {
              ...definition,
              id: method === "POST" ? "rejected-prerequisites" : definition.id,
              expectedVersion: method === "POST" ? undefined : before.version,
              authentication: item.authentication,
              credentialImport: mapping,
              credential: { kind: "import", value: JSON.stringify(item.credential) },
            },
          },
        );
        const paths = item.paths.map((path) =>
          path === "credential.privateKey" || path === "credential.issuer" ? "credential" : path,
        );
        await rejected(response, [...new Set(paths)]);
        assert.deepEqual(await rows(), stored);
      });
    }
  for (const method of ["POST", "PUT"]) {
    const response = await f.call(
      method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/shared-prerequisites",
      {
        method,
        body: {
          ...definition,
          id: method === "POST" ? "corrected-prerequisites" : definition.id,
          expectedVersion: method === "POST" ? undefined : before.version,
          credential: data,
        },
      },
    );
    assert.equal(response.status, method === "POST" ? 201 : 200, await response.clone().text());
  }
  assert.equal(providerCalls, 0);
});
