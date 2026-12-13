import assert from "node:assert/strict";
import test from "node:test";
import { intakeFixture } from "./support/intake.ts";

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
    { displayName: "min:1", "authentication.method": "invalid_union", "audience.0": "type:string" },
  );
});
