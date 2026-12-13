import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { signingKey } from "./support/intake-providers.ts";

function base(siteId: string, id: string) {
  return {
    id,
    displayName: id,
    ownership: "shared",
    audience: [siteId],
    apiHosts: ["https://provider.example/base"],
    authentication: { method: "static" },
  };
}
async function rejected(response: Response) {
  assert.equal(response.status, 400, await response.clone().text());
  return (await response.json()).error;
}
const error = (fields: { path: string; rule: string }[], message = "The request is invalid") => ({
  code: "invalid-request",
  message,
  fields,
});

test("shared none credentials preserve the method error and null clearing rule", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  for (const ownership of ["shared", "personal"])
    for (const credential of [{ kind: "token", value: "synthetic-token" }, null]) {
      const response = await f.call("/v1/admin/definitions", {
        body: {
          ...base(f.siteId, "none-input"),
          authentication: { method: "none" },
          ownership,
          credential,
        },
      });
      assert.deepEqual(
        await rejected(response),
        error([
          {
            path: "credential",
            rule: credential === null ? "shared-credential-only" : "method-has-no-input-credential",
          },
        ]),
      );
    }
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
  const accepted = await f.call("/v1/admin/definitions", {
    body: { ...base(f.siteId, "public-provider"), authentication: { method: "none" } },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});

test("a lone webhook credential failure retains its specific response", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const response = await f.call("/v1/admin/definitions", {
    body: {
      ...base(f.siteId, "webhook-error"),
      credentialPlacement: { kind: "webhook-url" },
      credential: { kind: "token", value: "https://other.example/base/private" },
    },
  });
  assert.deepEqual(
    await rejected(response),
    error(
      [{ path: "credential.value", rule: "fixed-webhook-url" }],
      "The webhook URL must use the configured API base and a literal path",
    ),
  );
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
  const accepted = await f.call("/v1/admin/definitions", {
    body: {
      ...base(f.siteId, "webhook-valid"),
      credentialPlacement: { kind: "webhook-url" },
      credential: { kind: "token", value: "https://provider.example/base/literal-path" },
    },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});

test("JWT fields retain independent diagnostics after normal or imported shape failures", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const template = structuredClone(
    templates.find((entry) => entry.id === "app-store-connect")!.definition,
  );
  assert.ok(template.authentication?.method === "signed_jwt_direct");
  template.authentication.jwt.subject = { credential: "subject" };
  const key = signingKey("ES256");
  const required = [
    { path: "credential.keyId", rule: "required" },
    { path: "credential.subject", rule: "required" },
  ];
  for (const ownership of ["shared", "personal"] as const) {
    const id = `field-errors-${ownership}`;
    const created = await f.call("/v1/admin/definitions", {
      body: {
        ...template,
        id,
        ownership,
        audience: [f.siteId],
        credentialImport: {
          format: "json",
          fields: {
            privateKey: ["privateKey"],
            issuer: ["issuer"],
            keyId: ["keyId"],
            subject: ["subject"],
          },
        },
      },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const write = async (credential: unknown) => {
      if (ownership === "personal")
        return f.call(`/v1/definitions/${id}/credential`, {
          method: "PUT",
          bearer: f.app.bearer,
          body: { credential },
        });
      const current = (await (await f.call(`/v1/admin/definitions/${id}`)).json()).definition;
      return f.call(`/v1/admin/definitions/${id}/secrets`, {
        method: "PUT",
        body: { expectedVersion: current.version, credential },
      });
    };
    const before = await f.db.selectFrom("connections").selectAll().execute();
    const definitionsBefore = await f.db.selectFrom("definitions").selectAll().execute();
    for (const [credential, expected] of [
      [
        { kind: "jwt", privateKey: "", issuer: "issuer" },
        [{ path: "credential.privateKey", rule: "min:1" }, ...required],
      ],
      [
        { kind: "jwt", privateKey: "synthetic-malformed-key", issuer: "" },
        [
          { path: "credential.issuer", rule: "min:1" },
          { path: "privateKey", rule: "supported-signing-key" },
          ...required,
        ],
      ],
      [
        { kind: "jwt", privateKey: key.privateKey, issuer: "" },
        [{ path: "credential.issuer", rule: "min:1" }, ...required],
      ],
      [
        {
          kind: "import",
          value: JSON.stringify({ privateKey: "synthetic-malformed-key", issuer: "" }),
        },
        [
          { path: "credential", rule: "import-fields" },
          { path: "privateKey", rule: "supported-signing-key" },
          ...required,
        ],
      ],
    ] as const) {
      assert.deepEqual(await rejected(await write(credential)), error([...expected]));
      assert.deepEqual(await f.db.selectFrom("connections").selectAll().execute(), before);
      assert.deepEqual(
        await f.db.selectFrom("definitions").selectAll().execute(),
        definitionsBefore,
      );
    }
    const accepted = await write({
      kind: "jwt",
      privateKey: key.privateKey,
      issuer: "issuer",
      keyId: "key",
      subject: "subject",
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    const imported = await write({
      kind: "import",
      value: JSON.stringify({
        privateKey: key.privateKey,
        issuer: "issuer",
        keyId: "key",
        subject: "subject",
      }),
    });
    assert.equal(imported.status, 200, await imported.clone().text());
  }
});

test("both header pair fields are checked when one value fails", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const definition = {
    ...base(f.siteId, "header-fields"),
    credentialPlacement: {
      kind: "header-pair",
      usernameHeader: "X-User",
      passwordHeader: "X-Password",
    },
  };
  for (const [username, usernameRule] of [
    ["初", "header-safe"],
    ["", "min:1"],
    ["bad:name", "basic-username"],
  ]) {
    const response = await f.call("/v1/admin/definitions", {
      body: { ...definition, credential: { kind: "basic", username, password: "初" } },
    });
    assert.deepEqual(
      await rejected(response),
      error([
        { path: "credential.username", rule: usernameRule! },
        { path: "credential.password", rule: "header-safe" },
      ]),
    );
  }
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
  const accepted = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: { kind: "basic", username: "user", password: "password" } },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});

test("webhook credential kind is independent of API host validity", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const response = await f.call("/v1/admin/definitions", {
    body: {
      ...base(f.siteId, "webhook-kind"),
      apiHosts: ["http://invalid.example"],
      credentialPlacement: { kind: "webhook-url" },
      credential: { kind: "basic", username: "user", password: "password" },
    },
  });
  assert.deepEqual(
    await rejected(response),
    error(
      [
        { path: "apiHosts.0", rule: "https-base-url" },
        { path: "credential.kind", rule: "token" },
      ],
      "The definition is invalid",
    ),
  );
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
});

test("expired temporary AWS input is checked beside invalid sibling fields", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const definition = {
    ...base(f.siteId, "expired-aws"),
    apiHosts: ["https://ce.us-east-1.amazonaws.com"],
    credentialPlacement: { kind: "aws-sigv4", service: "ce", region: "us-east-1" },
  };
  const input = {
    kind: "aws",
    accessKeyId: "ABCDEFGHIJKLMNOP",
    secretAccessKey: "ABCDEFGHIJKLMNOP",
    sessionToken: "ABCDEFGHIJKLMNOP",
    expiresAt: "2000-01-01T00:00:00.000Z",
  };
  for (const [invalid, path] of [
    [{ accessKeyId: "!" }, "credential.accessKeyId"],
    [{ secretAccessKey: "bad" }, "credential.secretAccessKey"],
  ] as const) {
    const result = await rejected(
      await f.call("/v1/admin/definitions", {
        body: { ...definition, credential: { ...input, ...invalid } },
      }),
    );
    assert.deepEqual(
      result.fields.map((field: { path: string }) => field.path).sort(),
      [path, "credential.expiresAt"].sort(),
    );
    assert.equal(
      new Set(
        result.fields.map((field: { path: string; rule: string }) => `${field.path}:${field.rule}`),
      ).size,
      result.fields.length,
    );
  }
  assert.deepEqual(await f.db.selectFrom("definitions").selectAll().execute(), []);
  const accepted = await f.call("/v1/admin/definitions", {
    body: { ...definition, credential: { ...input, expiresAt: "2099-01-01T00:00:00.000Z" } },
  });
  assert.equal(accepted.status, 201, await accepted.clone().text());
});
