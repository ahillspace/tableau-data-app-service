import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

async function rejected(response: Response) {
  assert.equal(response.status, 400, await response.clone().text());
  return (await response.json()).error as {
    code: string;
    message: string;
    fields: { path: string; rule: string }[];
  };
}
function fieldPaths(error: Awaited<ReturnType<typeof rejected>>, expected: readonly string[]) {
  assert.deepEqual(
    [...new Set(error.fields.map((field) => field.path))].sort(),
    [...expected].sort(),
  );
  assert.equal(
    new Set(error.fields.map((field) => `${field.path}:${field.rule}`)).size,
    error.fields.length,
  );
}

test("required JWT import selectors survive invalid sibling selectors", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "app-store-connect")!.definition,
  );
  assert.ok(template.authentication?.method === "signed_jwt_direct");
  template.authentication.jwt.subject = { credential: "subject" };
  const complete = {
    privateKey: ["privateKey"],
    issuer: ["issuer"],
    subject: ["subject"],
    keyId: ["keyId"],
  };
  const key = signingKey("ES256");
  const definition = {
    ...template,
    id: "selector-prerequisites",
    ownership: "shared",
    audience: [f.siteId],
    credentialImport: { format: "json", fields: complete },
  };
  const created = await f.call("/v1/admin/definitions", {
    body: {
      ...definition,
      credential: {
        kind: "jwt",
        privateKey: key.privateKey,
        issuer: "issuer",
        subject: "subject",
        keyId: "key-id",
      },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const before = (await created.json()).definition;
  const rows = async () => ({
    definitions: await f.db.selectFrom("definitions").selectAll().execute(),
    connections: await f.db.selectFrom("connections").selectAll().execute(),
  });
  const stored = await rows();
  for (const [name, fields, expected] of [
    ["empty fields", {}, ["privateKey", "issuer", "subject", "keyId"]],
    ["missing issuer", { privateKey: ["privateKey"] }, ["issuer", "subject", "keyId"]],
    ["missing private key", { issuer: ["issuer"] }, ["privateKey", "subject", "keyId"]],
    [
      "malformed issuer",
      { privateKey: ["privateKey"], issuer: [] },
      ["issuer", "subject", "keyId"],
    ],
    ["known key ID", { privateKey: ["privateKey"], keyId: ["keyId"] }, ["issuer", "subject"]],
    ["known subject", { privateKey: ["privateKey"], subject: ["subject"] }, ["issuer", "keyId"]],
    ["malformed required selectors", { ...complete, keyId: [], subject: 17 }, ["keyId", "subject"]],
  ] as const)
    for (const method of ["POST", "PUT"])
      await t.test(`${method} ${name}`, async () => {
        const response = await f.call(
          method === "POST"
            ? "/v1/admin/definitions"
            : "/v1/admin/definitions/selector-prerequisites",
          {
            method,
            body: {
              ...definition,
              id: method === "POST" ? "rejected-selectors" : definition.id,
              expectedVersion: method === "POST" ? undefined : before.version,
              credentialImport: { format: "json", fields },
            },
          },
        );
        fieldPaths(
          await rejected(response),
          expected.map((field) => `credentialImport.fields.${field}`),
        );
        assert.deepEqual(await rows(), stored);
      });
  for (const method of ["POST", "PUT"])
    await t.test(`${method} unrelated authentication field`, async () => {
      const response = await f.call(
        method === "POST"
          ? "/v1/admin/definitions"
          : "/v1/admin/definitions/selector-prerequisites",
        {
          method,
          body: {
            ...definition,
            id: method === "POST" ? "rejected-auth-selector" : definition.id,
            expectedVersion: method === "POST" ? undefined : before.version,
            authentication: { ...definition.authentication, unknownField: true },
            credentialImport: { format: "json", fields: { privateKey: ["privateKey"] } },
          },
        },
      );
      fieldPaths(await rejected(response), [
        "authentication",
        "credentialImport.fields.issuer",
        "credentialImport.fields.subject",
        "credentialImport.fields.keyId",
      ]);
      assert.deepEqual(await rows(), stored);
    });
});

test("temporary AWS pair and expiry checks use only their own fields", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const definition = {
    id: "temporary-prerequisites",
    displayName: "Temporary credentials",
    ownership: "shared",
    audience: [f.siteId],
    authentication: { method: "static" },
    credentialPlacement: { kind: "aws-sigv4", service: "ce", region: "us-east-1" },
    apiHosts: ["https://ce.us-east-1.amazonaws.com"],
  };
  const input = {
    kind: "aws",
    accessKeyId: "ABCDEFGHIJKLMNOP",
    secretAccessKey: "ABCDEFGHIJKLMNOP",
    sessionToken: "ABCDEFGHIJKLMNOP",
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  for (const [name, credential, change, expected] of [
    [
      "token without expiry and missing key",
      { ...input, accessKeyId: undefined, expiresAt: undefined },
      {},
      ["credential.accessKeyId", "credential"],
    ],
    [
      "token without expiry and mistyped secret",
      { ...input, secretAccessKey: 17, expiresAt: undefined },
      {},
      ["credential.secretAccessKey", "credential"],
    ],
    [
      "expiry without token and missing secret",
      { ...input, secretAccessKey: undefined, sessionToken: undefined },
      {},
      ["credential.secretAccessKey", "credential"],
    ],
    [
      "both temporary fields absent",
      { ...input, accessKeyId: undefined, sessionToken: undefined, expiresAt: undefined },
      {},
      ["credential.accessKeyId"],
    ],
    [
      "unusable session token",
      { ...input, accessKeyId: undefined, sessionToken: 17, expiresAt: undefined },
      {},
      ["credential.accessKeyId", "credential.sessionToken"],
    ],
    [
      "unusable token format",
      { ...input, accessKeyId: undefined, sessionToken: "bad token", expiresAt: undefined },
      {},
      ["credential.accessKeyId", "credential.sessionToken"],
    ],
    [
      "unusable expiry",
      { ...input, accessKeyId: undefined, expiresAt: 17 },
      {},
      ["credential.accessKeyId", "credential.expiresAt"],
    ],
    [
      "expired input and malformed region",
      { ...input, expiresAt: "2000-01-01T00:00:00.000Z" },
      { credentialPlacement: { ...definition.credentialPlacement, region: "us-east" } },
      ["credentialPlacement.region", "credential.expiresAt"],
    ],
    [
      "expired input and two invalid siblings",
      { ...input, accessKeyId: undefined, expiresAt: "2000-01-01T00:00:00.000Z" },
      { credentialPlacement: { ...definition.credentialPlacement, region: "us-east" } },
      ["credentialPlacement.region", "credential.accessKeyId", "credential.expiresAt"],
    ],
  ] as const)
    await t.test(name, async () => {
      const result = await rejected(
        await f.call("/v1/admin/definitions", { body: { ...definition, ...change, credential } }),
      );
      fieldPaths(result, expected);
      assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
    });
  const single = await rejected(
    await f.call("/v1/admin/definitions", {
      body: { ...definition, credential: { ...input, expiresAt: undefined } },
    }),
  );
  assert.deepEqual(single, {
    code: "invalid-request",
    message: "The request is invalid",
    fields: [
      { path: "credential", rule: "Temporary AWS credentials require a session token and expiry" },
    ],
  });
  const accepted = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: input },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});

test("machine ownership is checked beside an invalid client ID", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "airbyte-cloud")!.definition,
  );
  assert.ok(template.authentication?.method === "client_credentials");
  assert.ok("clientId" in template.authentication.clientAuthentication);
  const valid = template.authentication;
  const invalid = {
    ...valid,
    clientAuthentication: { ...valid.clientAuthentication, clientId: "" },
  };
  for (const [ownership, authentication, expected] of [
    ["personal", invalid, ["authentication.clientAuthentication.clientId", "ownership"]],
    [
      "personal",
      { ...valid, tokenEndpoint: "http://invalid.example" },
      ["authentication.tokenEndpoint", "ownership"],
    ],
    ["shared", invalid, ["authentication.clientAuthentication.clientId"]],
    ["personal", valid, ["ownership"]],
    ["personal", { method: "unknown" }, ["authentication.method"]],
  ] as const)
    await t.test(`${ownership} ${authentication.method}`, async () => {
      const result = await rejected(
        await f.call("/v1/admin/definitions", {
          body: {
            ...template,
            id: "machine-prerequisites",
            audience: [f.siteId],
            ownership,
            authentication,
          },
        }),
      );
      fieldPaths(result, expected);
      if (expected.some((path) => path === "ownership"))
        assert.ok(
          result.fields.some(
            (field) =>
              field.path === "ownership" && field.rule === "client-credentials-shared-only",
          ),
        );
      assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
    });
  const accepted = await f.call("/v1/admin/definitions", {
    body: { ...template, id: "valid-machine", audience: [f.siteId] },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});
