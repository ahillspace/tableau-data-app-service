import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

test("import endpoint checks use only the recognized method, endpoint and selector", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "google-service-account")!.definition,
  );
  assert.ok(template.authentication?.method === "jwt_bearer");
  assert.ok(template.credentialImport);
  const auth = template.authentication;
  const mapping = template.credentialImport;
  const key = signingKey();
  const file = {
    private_key: key.privateKey,
    client_email: "fixture@example.test",
    private_key_id: "fixture-key",
    token_uri: auth.tokenEndpoint,
  };
  const definition = { ...template, id: "endpoint-prerequisites", audience: [f.siteId] };
  const created = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: { kind: "import", value: JSON.stringify(file) } },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const version = (await created.json()).definition.version;
  const rows = async () => ({
    definitions: await f.db.selectFrom("definitions").selectAll().execute(),
    connections: await f.db.selectFrom("connections").selectAll().execute(),
  });
  const stored = await rows();
  const mismatch = "https://different.example/token";
  const direct = { method: "signed_jwt_direct", jwt: auth.jwt };
  const exchange = {
    method: "signed_jwt_exchange",
    tokenEndpoint: auth.tokenEndpoint,
    jwt: auth.jwt,
    response: {
      ...auth.response,
      mapping: { accessToken: ["access_token"], expiresAt: ["expires_at"] },
    },
  };
  const cases = [
    { name: "mismatch", authentication: auth, uri: mismatch, paths: ["credential"] },
    {
      name: "missing response",
      authentication: { ...auth, response: undefined },
      uri: mismatch,
      paths: ["authentication.response", "credential"],
    },
    {
      name: "missing client auth",
      authentication: { ...auth, clientAuthentication: undefined },
      uri: mismatch,
      paths: ["authentication.clientAuthentication", "credential"],
    },
    {
      name: "malformed client auth",
      authentication: { ...auth, clientAuthentication: { method: "unknown" } },
      uri: mismatch,
      paths: ["authentication.clientAuthentication.method", "credential"],
    },
    {
      name: "exchange response",
      authentication: { ...exchange, response: undefined },
      uri: mismatch,
      paths: ["authentication.response", "credential"],
    },
    {
      name: "mapping sibling",
      authentication: auth,
      credentialImport: { ...mapping, fields: { ...mapping.fields, keyId: [] } },
      uri: mismatch,
      paths: ["credentialImport.fields.keyId", "credential"],
    },
    {
      name: "mapping container",
      authentication: auth,
      credentialImport: { ...mapping, fields: [] },
      uri: mismatch,
      paths: ["credentialImport.fields", "credential"],
    },
    {
      name: "both siblings",
      authentication: { ...auth, response: undefined },
      credentialImport: { ...mapping, fields: [] },
      uri: mismatch,
      paths: ["authentication.response", "credentialImport.fields", "credential"],
    },
    {
      name: "invalid claim sibling",
      authentication: { ...auth, jwt: { ...auth.jwt, algorithm: "invalid" } },
      uri: mismatch,
      paths: ["authentication.jwt.algorithm", "credential"],
    },
    {
      name: "invalid format",
      authentication: auth,
      credentialImport: { ...mapping, format: "invalid" },
      uri: mismatch,
      paths: ["credentialImport.format"],
    },
    {
      name: "direct invalid format",
      authentication: direct,
      credentialImport: { ...mapping, format: "invalid" },
      uri: mismatch,
      paths: ["credentialImport.format", "credentialImport.tokenEndpoint"],
    },
    {
      name: "direct invalid selector",
      authentication: direct,
      credentialImport: { ...mapping, tokenEndpoint: [] },
      uri: mismatch,
      paths: ["credentialImport.tokenEndpoint"],
    },
    {
      name: "invalid selector",
      authentication: auth,
      credentialImport: { ...mapping, tokenEndpoint: [] },
      uri: mismatch,
      paths: ["credentialImport.tokenEndpoint"],
    },
    {
      name: "invalid configured endpoint",
      authentication: { ...auth, tokenEndpoint: "http://invalid.example/token" },
      uri: mismatch,
      paths: ["authentication.tokenEndpoint"],
    },
    {
      name: "unknown method",
      authentication: { ...auth, method: "unknown" },
      uri: mismatch,
      paths: ["authentication.method"],
    },
    {
      name: "direct selector",
      authentication: direct,
      uri: mismatch,
      paths: ["credentialImport.tokenEndpoint"],
    },
    {
      name: "direct malformed file endpoint",
      authentication: direct,
      uri: "invalid",
      paths: ["credentialImport.tokenEndpoint"],
    },
    {
      name: "direct auth sibling",
      authentication: { ...direct, jwt: { ...auth.jwt, algorithm: "invalid" } },
      uri: mismatch,
      paths: ["authentication.jwt.algorithm", "credentialImport.tokenEndpoint"],
    },
    {
      name: "direct mapping sibling",
      authentication: direct,
      credentialImport: { ...mapping, fields: { ...mapping.fields, keyId: [] } },
      uri: mismatch,
      paths: ["credentialImport.fields.keyId", "credentialImport.tokenEndpoint"],
    },
    {
      name: "direct mapping container",
      authentication: direct,
      credentialImport: { ...mapping, fields: [] },
      uri: mismatch,
      paths: ["credentialImport.fields", "credentialImport.tokenEndpoint"],
    },
    {
      name: "matching endpoint with bad response",
      authentication: { ...auth, response: undefined },
      uri: auth.tokenEndpoint,
      paths: ["authentication.response"],
    },
    {
      name: "missing file endpoint with bad response",
      authentication: { ...auth, response: undefined },
      uri: undefined,
      paths: ["authentication.response", "credential"],
    },
    {
      name: "invalid file endpoint with bad response",
      authentication: { ...auth, response: undefined },
      uri: "invalid",
      paths: ["authentication.response", "credential"],
    },
  ];
  for (const method of ["POST", "PUT"]) {
    for (const item of cases) {
      await t.test(`${method} ${item.name}`, async () => {
        const response = await f.call(
          method === "POST" ? "/v1/admin/definitions" : `/v1/admin/definitions/${definition.id}`,
          {
            method,
            body: {
              ...definition,
              id: method === "POST" ? "rejected-endpoint" : definition.id,
              expectedVersion: method === "PUT" ? version : undefined,
              authentication: item.authentication,
              credentialImport: item.credentialImport ?? mapping,
              credential: {
                kind: "import",
                value: JSON.stringify({ ...file, token_uri: item.uri }),
              },
            },
          },
        );
        assert.equal(response.status, 400, await response.clone().text());
        const fields = (await response.json()).error.fields as { path: string; rule: string }[];
        assert.deepEqual(fields.map((field) => field.path).sort(), [...item.paths].sort());
        assert.equal(
          new Set(fields.map((field) => `${field.path}:${field.rule}`)).size,
          fields.length,
        );
        for (const field of fields) {
          if (field.path === "credential") assert.equal(field.rule, "configured-token-endpoint");
          if (
            field.path === "credentialImport.tokenEndpoint" &&
            item.name.startsWith("direct") &&
            item.name !== "direct invalid selector"
          )
            assert.equal(field.rule, "token-endpoint-required");
        }
        assert.deepEqual(await rows(), stored);
      });
    }
  }
  for (const [name, authentication, credentialImport] of [
    ["matching", auth, mapping],
    ["normalized", { ...auth, tokenEndpoint: "https://oauth2.googleapis.com:443/token" }, mapping],
    ["exchange", exchange, mapping],
    ["direct corrected", direct, { ...mapping, tokenEndpoint: undefined }],
  ] as const) {
    const response = await f.call("/v1/admin/definitions", {
      body: {
        ...definition,
        id: name.replaceAll(" ", "-"),
        authentication,
        credentialImport,
        credential: { kind: "import", value: JSON.stringify(file) },
      },
    });
    assert.equal(response.status, 201, await response.clone().text());
  }
  const corrected = await f.call(`/v1/admin/definitions/${definition.id}`, {
    method: "PUT",
    body: {
      ...definition,
      expectedVersion: version,
      authentication: direct,
      credentialImport: { ...mapping, tokenEndpoint: undefined },
      credential: { kind: "import", value: JSON.stringify(file) },
    },
  });
  assert.equal(corrected.status, 200, await corrected.clone().text());
});
