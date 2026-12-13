import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

test("definition writes report independent field errors together and leave state unchanged", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const definition = {
    id: "diagnostics",
    displayName: "Diagnostics",
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: ["https://provider.example"],
    authentication: { method: "static" },
  };
  const badFields = {
    displayName: "",
    audience: ["00000000-0000-0000-0000-000000000000"],
    secrets: { signingSecret: "" },
    credential: { kind: "token", value: "" },
  };
  const rejected = async (
    method: string,
    path: string,
    body: unknown,
    expected: Record<string, string>,
  ) => {
    const response = await f.call(path, { method, body });
    assert.equal(response.status, 400, await response.clone().text());
    const result = await response.json();
    assert.equal(result.error.code, "invalid-request");
    assert.deepEqual(
      Object.fromEntries(
        result.error.fields.map((field: { path: string; rule: string }) => [
          field.path,
          field.rule,
        ]),
      ),
      expected,
    );
    assert.ok(!JSON.stringify(result).includes("00000000-0000-0000-0000-000000000000"));
    assert.ok(!JSON.stringify(result).includes("private-unknown-value"));
    for (const value of [
      "invalid-ownership",
      "valid-but-unrelated-secret",
      "valid-but-unrelated-token",
    ])
      assert.ok(!JSON.stringify(result).includes(value));
  };
  const common = {
    displayName: "min:1",
    "audience.0": "trusted-site",
    "secrets.signingSecret": "min:1",
    "credential.value": "min:1",
  };
  await rejected(
    "POST",
    "/v1/admin/definitions",
    { ...definition, ...badFields, ownership: "invalid-ownership" },
    {
      ...common,
      ownership: "one-of:shared|personal",
    },
  );
  assert.equal(await f.db.selectFrom("definitions").select("id").executeTakeFirst(), undefined);
  const create = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: { kind: "token", value: "initial-synthetic-token" } },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const before = (await create.json()).definition;
  const connectionsBefore = await f.db.selectFrom("connections").selectAll().execute();
  const secretsBefore = await f.db.selectFrom("definition_secrets").selectAll().execute();
  for (const [method, body, expected] of [
    [
      "PATCH",
      { ...badFields, notAField: "private-unknown-value" },
      { ...common, notAField: "unknown-field" },
    ],
    [
      "PUT",
      { ...definition, ...badFields, ownership: "invalid-ownership" },
      { ...common, ownership: "one-of:shared|personal" },
    ],
  ] as const) {
    await rejected(
      method,
      "/v1/admin/definitions/diagnostics",
      { ...body, expectedVersion: before.version },
      expected,
    );
    assert.deepEqual(
      (await (await f.call("/v1/admin/definitions/diagnostics")).json()).definition,
      before,
    );
    assert.deepEqual(await f.db.selectFrom("connections").selectAll().execute(), connectionsBefore);
    assert.deepEqual(
      await f.db.selectFrom("definition_secrets").selectAll().execute(),
      secretsBefore,
    );
  }
  await rejected(
    "POST",
    "/v1/admin/definitions",
    {
      ...definition,
      id: "bad-prerequisites",
      displayName: "",
      authentication: { method: "unknown" },
      audience: [12],
      secrets: { signingSecret: "valid-but-unrelated-secret" },
      credential: { kind: "token", value: "valid-but-unrelated-token" },
    },
    {
      displayName: "min:1",
      "authentication.method": "invalid_union",
      "audience.0": "type:string",
      "secrets.signingSecret": "webhook-not-configured",
    },
  );
});

test("definition writes collect binding, credential and secret diagnostics independently", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const definition = {
    id: "mixed-diagnostics",
    displayName: "Mixed diagnostics",
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: ["https://provider.example"],
    authentication: { method: "static" },
  };
  const created = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: { kind: "token", value: "synthetic-existing-token" } },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const before = (await created.json()).definition;
  const rows = async () => ({
    definitions: await f.db.selectFrom("definitions").selectAll().execute(),
    connections: await f.db.selectFrom("connections").selectAll().execute(),
    secrets: await f.db.selectFrom("definition_secrets").selectAll().execute(),
  });
  const stored = await rows();
  const writes = [
    {
      displayName: "",
      audience: ["00000000-0000-0000-0000-000000000000"],
      credential: { kind: "basic", username: "synthetic-user", password: "synthetic-password" },
      secrets: { signingSecret: "synthetic-signing-secret" },
      operations: { "missing.operation": { enabled: true, contractMajor: 1, options: {} } },
      expected: [
        "displayName",
        "audience.0",
        "credential.kind",
        "secrets.signingSecret",
        "operations.missing.operation.contractMajor",
      ],
    },
    {
      credential: { kind: "token", value: "" },
      secrets: { signingSecret: "synthetic-signing-secret" },
      expected: ["credential.value", "secrets.signingSecret"],
    },
    {
      credential: { kind: "basic", username: "synthetic-user", password: "synthetic-password" },
      secrets: { clientSecret: "", signingSecret: "synthetic-signing-secret" },
      expected: ["credential.kind", "secrets.clientSecret", "secrets.signingSecret"],
    },
  ];
  for (const { expected, ...write } of writes) {
    for (const method of ["POST", "PATCH", "PUT"]) {
      const path =
        method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/mixed-diagnostics";
      const body =
        method === "PATCH"
          ? { ...write, expectedVersion: before.version }
          : {
              ...definition,
              ...write,
              ...(method === "POST"
                ? { id: "rejected-mixed" }
                : { expectedVersion: before.version }),
            };
      const response = await f.call(path, { method, body });
      assert.equal(response.status, 400, await response.clone().text());
      const result = await response.json();
      const expectedPaths =
        method === "PUT" && write.operations
          ? [...expected.filter((path) => !path.startsWith("operations.")), "operations"]
          : expected;
      assert.deepEqual(
        result.error.fields.map((field: { path: string }) => field.path).sort(),
        [...expectedPaths].sort(),
      );
      for (const value of ["synthetic-user", "synthetic-password", "synthetic-signing-secret"])
        assert.ok(!JSON.stringify(result).includes(value));
      assert.deepEqual(await rows(), stored);
    }
  }
  for (const [invalid, expected] of [
    [
      { ownership: "invalid" },
      [
        "ownership",
        "credential.kind",
        "secrets.signingSecret",
        "operations.missing.operation.contractMajor",
      ],
    ],
    [
      { credentialPlacement: { kind: "invalid" } },
      [
        "credentialPlacement.kind",
        "secrets.signingSecret",
        "operations.missing.operation.contractMajor",
      ],
    ],
    [{ webhook: 17 }, ["webhook", "credential.kind", "operations.missing.operation.contractMajor"]],
    [
      { apiHosts: ["http://invalid.example"] },
      [
        "apiHosts.0",
        "credential.kind",
        "secrets.signingSecret",
        "operations.missing.operation.contractMajor",
      ],
    ],
  ] as const) {
    const response = await f.call("/v1/admin/definitions", {
      body: {
        ...definition,
        credential: writes[0]!.credential,
        secrets: writes[0]!.secrets,
        operations: writes[0]!.operations,
        ...invalid,
        id: "invalid-prerequisites",
        displayName: "Valid name",
        audience: [f.siteId],
      },
    });
    assert.equal(response.status, 400, await response.clone().text());
    const result = await response.json();
    assert.deepEqual(
      result.error.fields.map((field: { path: string }) => field.path).sort(),
      [...expected].sort(),
    );
    assert.deepEqual(await rows(), stored);
  }
});

test("mixed JWT diagnostics preserve required key IDs and leave working credentials unchanged", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = templates.find((entry) => entry.id === "app-store-connect")!;
  const key = signingKey("ES256");
  const credential = { kind: "jwt", privateKey: key.privateKey, issuer: "synthetic-issuer" };
  const definition = {
    ...template.definition,
    id: "jwt-diagnostics",
    audience: [f.siteId],
    ownership: "shared",
  };
  const created = await f.call("/v1/admin/definitions", {
    body: {
      ...definition,
      credential: { ...credential, keyId: "synthetic-key-id" },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const before = (await created.json()).definition;
  const connections = await f.db.selectFrom("connections").selectAll().execute();
  for (const method of ["POST", "PATCH", "PUT"]) {
    const write = { credential, secrets: { signingSecret: "synthetic-unused-secret" } };
    const response = await f.call(
      method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/jwt-diagnostics",
      {
        method,
        body:
          method === "PATCH"
            ? { ...write, expectedVersion: before.version }
            : {
                ...definition,
                ...write,
                ...(method === "POST"
                  ? { id: "rejected-jwt-diagnostics" }
                  : { expectedVersion: before.version }),
              },
      },
    );
    assert.equal(response.status, 400, await response.clone().text());
    const result = await response.json();
    assert.deepEqual(result.error.fields, [
      { path: "credential.keyId", rule: "required" },
      { path: "secrets.signingSecret", rule: "webhook-not-configured" },
    ]);
    assert.ok(!JSON.stringify(result).includes(key.privateKey));
    assert.ok(!JSON.stringify(result).includes("synthetic-unused-secret"));
    assert.deepEqual(
      (await (await f.call("/v1/admin/definitions/jwt-diagnostics")).json()).definition,
      before,
    );
    assert.deepEqual(await f.db.selectFrom("connections").selectAll().execute(), connections);
  }
  for (const method of ["POST", "PATCH", "PUT"]) {
    const credentialImport = {
      format: "json",
      fields: { privateKey: ["privateKey"], issuer: ["issuer"] },
    };
    const response = await f.call(
      method === "POST" ? "/v1/admin/definitions" : "/v1/admin/definitions/jwt-diagnostics",
      {
        method,
        body:
          method === "PATCH"
            ? { displayName: "", credentialImport, expectedVersion: before.version }
            : {
                ...definition,
                displayName: "",
                credentialImport,
                ...(method === "POST"
                  ? { id: "rejected-jwt-import" }
                  : { expectedVersion: before.version }),
              },
      },
    );
    assert.equal(response.status, 400, await response.clone().text());
    const fields = (await response.json()).error.fields;
    assert.deepEqual(
      fields.map((field: { path: string }) => field.path).sort(),
      method === "PATCH"
        ? ["credentialImport", "displayName"]
        : ["credentialImport.fields.keyId", "displayName"],
    );
    assert.deepEqual(
      (await (await f.call("/v1/admin/definitions/jwt-diagnostics")).json()).definition,
      before,
    );
    assert.deepEqual(await f.db.selectFrom("connections").selectAll().execute(), connections);
  }
});
