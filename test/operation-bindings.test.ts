import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { defineOperation, type ProviderPackage } from "../src/extensions/provider.ts";
import { intakeFixture } from "./support/intake.ts";

const packageFixture: ProviderPackage = {
  id: "fixture",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "fixture.normalized",
      contractMajor: 1,
      description: "Return normalized public options.",
      options: z.object({ label: z.string().trim(), count: z.number().default(2) }),
      input: z.strictObject({}),
      output: z.strictObject({ label: z.string(), count: z.number() }),
      example: {},
      async run({ options }) {
        return options;
      },
    }),
    ...[
      {
        name: "list",
        schema: z
          .string()
          .transform((value) => value.split(","))
          .pipe(z.array(z.string())),
      },
      {
        name: "seconds",
        schema: z
          .number()
          .transform((value) => value * 3600)
          .pipe(z.number()),
      },
    ].map(({ name, schema }) =>
      defineOperation({
        name: `fixture.${name}`,
        contractMajor: 1,
        description: "Return transformed public options.",
        options: z.strictObject({ value: schema }),
        input: z.strictObject({}),
        output: z.unknown(),
        example: {},
        async run({ options }) {
          return options;
        },
      }),
    ),
  ],
};

function definition(siteId: string, id: string, name: string, options: unknown) {
  return {
    id,
    displayName: id,
    enabled: true,
    ownership: "shared",
    authentication: { method: "none" },
    scopes: [],
    apiHosts: ["https://provider.example.test"],
    credentialPlacement: { kind: "bearer" },
    audience: [siteId],
    operations: { [name]: { contractMajor: 1, enabled: true, options } },
  };
}

test("saved options remain normalized through create, edit, replica reload and invocation", async (t) => {
  const f = await intakeFixture(false, [packageFixture]);
  t.after(() => f.close());
  const name = "fixture.normalized";
  const path = "/v1/admin/definitions/normalized";
  const created = await f.call("/v1/admin/definitions", {
    body: definition(f.siteId, "normalized", name, { label: " first ", extra: "discard" }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const first = (await created.json()).definition;
  assert.deepEqual(first.operations[name].options, { label: "first", count: 2 });
  const replica = await f.replica();
  async function verify(options: object) {
    await replica.c.definitions.current({ force: true });
    const discovery = await f.call("/v1/discovery", {
      origin: replica.origin,
      bearer: f.app.bearer,
    });
    const provider = (await discovery.json()).providers.find(
      (item: { id: string }) => item.id === "normalized",
    );
    assert.equal(provider.operations[0].state, "available");
    const invoked = await f.call(`/v1/capabilities/normalized/${name}`, {
      origin: replica.origin,
      bearer: f.app.bearer,
      body: { input: {} },
    });
    assert.equal(invoked.status, 200, await invoked.clone().text());
    assert.deepEqual(await invoked.json(), { result: options });
  }
  await verify({ label: "first", count: 2 });
  const edited = await f.call(path, {
    method: "PATCH",
    body: {
      expectedVersion: first.version,
      operations: { [name]: { contractMajor: 1, enabled: true, options: { label: " next " } } },
    },
  });
  assert.equal(edited.status, 200, await edited.clone().text());
  await verify({ label: "next", count: 2 });
  const second = (await edited.json()).definition;
  const invalid = await f.call(path, {
    method: "PATCH",
    body: {
      expectedVersion: second.version,
      operations: { [name]: { contractMajor: 1, enabled: true, options: { label: 2 } } },
    },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.fields[0].path, `operations.${name}.options.label`);
  await verify({ label: "next", count: 2 });
});

test("bindings reject options that cannot be parsed again without changing their saved value", async (t) => {
  const f = await intakeFixture(false, [packageFixture]);
  t.after(() => f.close());
  for (const [suffix, value] of [
    ["list", "name,id"],
    ["seconds", 2],
  ] as const) {
    const name = `fixture.${suffix}`;
    const body = definition(f.siteId, suffix, name, { value });
    const created = await f.call("/v1/admin/definitions", { body });
    assert.equal(created.status, 400, await created.clone().text());
    assert.deepEqual((await created.json()).error.fields, [
      { path: `operations.${name}.options`, rule: "stable-json-options" },
    ]);
    const empty = await f.call("/v1/admin/definitions", { body: { ...body, operations: {} } });
    assert.equal(empty.status, 201);
    const current = (await empty.json()).definition;
    const edited = await f.call(`/v1/admin/definitions/${suffix}`, {
      method: "PATCH",
      body: { expectedVersion: current.version, operations: body.operations },
    });
    assert.equal(edited.status, 400, await edited.clone().text());
    const unchanged = await f.call(`/v1/admin/definitions/${suffix}`);
    assert.equal((await unchanged.json()).definition.version, current.version);

    // Model options saved by an earlier package deployment before stable normalization checks.
    const legacy = {
      contractMajor: 1,
      enabled: true,
      options: { value: suffix === "list" ? ["name", "id"] : 7200 },
    };
    const row = await f.db
      .selectFrom("definitions")
      .select("configuration")
      .where("id", "=", suffix)
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("definitions")
      .set({
        configuration: JSON.stringify({ ...row.configuration, operations: { [name]: legacy } }),
      })
      .where("id", "=", suffix)
      .execute();
    await f.c.definitions.current({ force: true });
    const discovery = await f.call("/v1/discovery", { bearer: f.app.bearer });
    const provider = (await discovery.json()).providers.find(
      (item: { id: string }) => item.id === suffix,
    );
    assert.equal(provider.operations[0].state, "unavailable");
    const invocation = await f.call(`/v1/capabilities/${suffix}/${name}`, {
      bearer: f.app.bearer,
      body: { input: {} },
    });
    assert.equal(invocation.status, 503);
    const detached = await f.call(`/v1/admin/definitions/${suffix}`, {
      method: "PATCH",
      body: {
        expectedVersion: current.version,
        operations: { [name]: { ...legacy, enabled: false } },
      },
    });
    assert.equal(detached.status, 200, await detached.clone().text());
    assert.deepEqual((await detached.json()).definition.operations[name].options, legacy.options);
  }
});
