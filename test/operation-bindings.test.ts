import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import { Extensions } from "../src/connections/extensions.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { defineOperation, type ProviderPackage } from "../src/extensions/provider.ts";
import { currentRevision } from "../src/persistence/revision.ts";
import { intakeFixture } from "./support/intake.ts";

const selectedOptions: unknown[] = [];
const dispatchedOptions: unknown[] = [];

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
      {
        name: "capped-seconds",
        schema: z
          .number()
          .transform((value) => Math.min(value * 3600, 86400))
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
        requiredApiHosts(options) {
          selectedOptions.push(options);
          return ["https://provider.example.test"];
        },
        async run({ options }) {
          dispatchedOptions.push(options);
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
    ["capped-seconds", 12],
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
      options: { value: suffix === "list" ? ["name", "id"] : suffix === "seconds" ? 7200 : 43200 },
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
    const selectedBefore = selectedOptions.length;
    const dispatchedBefore = dispatchedOptions.length;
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
    assert.equal(selectedOptions.length, selectedBefore);
    assert.equal(dispatchedOptions.length, dispatchedBefore);
    const detached = await f.call(`/v1/admin/definitions/${suffix}`, {
      method: "PATCH",
      body: {
        expectedVersion: current.version,
        operations: { [name]: { ...legacy, enabled: false } },
      },
    });
    assert.equal(detached.status, 200, await detached.clone().text());
    const detachedView = (await detached.json()).definition;
    assert.deepEqual(detachedView.operations[name].options, legacy.options);
    if (suffix === "capped-seconds") {
      const out: string[] = [],
        err: string[] = [];
      const deps: CliDeps = {
        fetch,
        store: {
          get: async (key) =>
            key === "current-service" ? f.origin : key === f.origin ? f.grant.bearer : undefined,
          set: async () => {},
          delete: async () => {},
        },
        env: {},
        open: async () => assert.fail("bind must not open a browser"),
        out: (value) => out.push(value),
        err: (value) => err.push(value),
      };
      const revision = await currentRevision(f.db);
      assert.equal(await tdas(["definitions", "bind", suffix, name], deps), 1);
      assert.match(err.join("\n"), /stable-json-options/);
      const retained = (await (await f.call(`/v1/admin/definitions/${suffix}`)).json()).definition;
      assert.equal(retained.version, detachedView.version);
      assert.deepEqual(retained.operations, detachedView.operations);
      assert.equal(await currentRevision(f.db), revision);
      assert.equal(selectedOptions.length, selectedBefore);
      assert.equal(dispatchedOptions.length, dispatchedBefore);

      // An actual replacement is fresh input, so it may normalize to a corrected stable value.
      const dir = await mkdtemp(join(tmpdir(), "tdas-binding-correction-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const file = join(dir, "options.json");
      await writeFile(file, JSON.stringify({ value: 24 }));
      out.length = 0;
      err.length = 0;
      assert.equal(
        await tdas(["definitions", "bind", suffix, name, file], deps),
        0,
        err.join("\n"),
      );
      const corrected = JSON.parse(out.join("\n")).definition;
      assert.equal(corrected.version, detachedView.version + 1);
      assert.deepEqual(corrected.operations[name], {
        contractMajor: 1,
        enabled: true,
        options: { value: 86400 },
      });
      const invoked = await f.call(`/v1/capabilities/${suffix}/${name}`, {
        bearer: f.app.bearer,
        body: { input: {} },
      });
      assert.equal(invoked.status, 200);
      assert.deepEqual(await invoked.json(), { result: { value: 86400 } });
    }
  }
});

test("repeated CLI and API binds compare normalized options without version, revision or audit changes", async (t) => {
  const f = await intakeFixture(false, [packageFixture]);
  t.after(() => f.close());
  const dir = await mkdtemp(join(tmpdir(), "tdas-binding-options-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "options.json");
  await writeFile(file, JSON.stringify({ label: "first" }));
  const name = "fixture.normalized";
  const path = "/v1/admin/definitions/repeated";
  const created = await f.call("/v1/admin/definitions", {
    body: { ...definition(f.siteId, "repeated", name, {}), operations: {} },
  });
  assert.equal(created.status, 201);
  const out: string[] = [],
    err: string[] = [];
  const deps: CliDeps = {
    fetch,
    store: {
      get: async (key) =>
        key === "current-service" ? f.origin : key === f.origin ? f.grant.bearer : undefined,
      set: async () => {},
      delete: async () => {},
    },
    env: {},
    open: async () => assert.fail("bind must not open a browser"),
    out: (value) => out.push(value),
    err: (value) => err.push(value),
  };
  const bind = async () => {
    out.length = 0;
    err.length = 0;
    assert.equal(
      await tdas(["definitions", "bind", "repeated", name, file], deps),
      0,
      err.join("\n"),
    );
    return JSON.parse(out.join("\n")).definition;
  };
  const state = async () => ({
    revision: await currentRevision(f.db),
    updates: (
      await f.db
        .selectFrom("audit")
        .select("id")
        .where("action", "=", "definition.update")
        .where("target", "=", "repeated")
        .execute()
    ).length,
  });
  const first = await bind();
  assert.deepEqual(first.operations[name].options, { label: "first", count: 2 });
  const before = await state();
  assert.equal((await bind()).version, first.version);
  assert.deepEqual(await state(), before);
  const equivalent = await f.call(path, {
    method: "PATCH",
    body: {
      expectedVersion: first.version,
      operations: {
        [name]: { contractMajor: 1, enabled: true, options: { label: " first ", count: 2 } },
      },
    },
  });
  assert.equal(equivalent.status, 200);
  assert.equal((await equivalent.json()).definition.version, first.version);
  assert.deepEqual(await state(), before);
  await writeFile(file, JSON.stringify({ label: "second" }));
  const second = await bind();
  assert.equal(second.version, first.version + 1);
  const changed = await state();
  assert.equal(changed.revision, before.revision + 1n);
  assert.equal(changed.updates, before.updates + 1);
  const stale = await f.call(path, {
    method: "PATCH",
    body: { expectedVersion: first.version, operations: second.operations },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "definition-conflict");
  assert.deepEqual(await state(), changed);
  assert.equal((await bind()).version, second.version);
  const mixed = await f.call(path, {
    method: "PATCH",
    body: {
      expectedVersion: second.version,
      operations: second.operations,
      displayName: "Renamed",
    },
  });
  assert.equal(mixed.status, 200, await mixed.clone().text());
  const renamed = (await mixed.json()).definition;
  assert.equal(renamed.version, second.version + 1);
  assert.equal(renamed.displayName, "Renamed");
  assert.deepEqual(renamed.operations, second.operations);
  const final = await state();
  assert.equal(final.revision, changed.revision + 1n);
  assert.equal(final.updates, changed.updates + 1);

  const staticDefinition = await f.call("/v1/admin/definitions", {
    body: {
      ...definition(f.siteId, "credential-write", name, { label: "first" }),
      authentication: { method: "static" },
    },
  });
  assert.equal(staticDefinition.status, 201);
  const staticView = (await staticDefinition.json()).definition;
  const credential = await f.call("/v1/admin/definitions/credential-write", {
    method: "PATCH",
    body: {
      expectedVersion: staticView.version,
      operations: staticView.operations,
      credential: { kind: "token", value: "synthetic-token" },
    },
  });
  assert.equal(credential.status, 200, await credential.clone().text());
  const credentialView = (await credential.json()).definition;
  assert.equal(credentialView.version, staticView.version + 1);
  assert.equal(credentialView.credential.set, true);
});

test("resolution preserves saved values with one parse while filling nested defaults", () => {
  let parses = 0;
  const seen: unknown[] = [];
  const operation = defineOperation({
    name: "defaults.read",
    contractMajor: 1,
    description: "Preserve saved options while adding defaults.",
    options: z
      .object({
        label: z.string().trim(),
        nested: z.object({ count: z.number().default(2) }),
        rows: z.array(z.object({ value: z.number(), enabled: z.boolean().default(true) })),
      })
      .superRefine(() => {
        parses++;
      }),
    input: z.strictObject({}),
    output: z.unknown(),
    example: {},
    requiredApiHosts(options) {
      seen.push(options);
      return [];
    },
    async run({ options }) {
      return options;
    },
  });
  const extensions = new Extensions({
    providerPackages: [
      {
        id: "defaults",
        version: "1.0.0",
        apiMajor: 1,
        operations: [operation],
      },
    ],
  });
  const name = operation.name;
  const binding = {
    contractMajor: 1,
    enabled: true,
    options: {
      label: "saved",
      nested: {},
      rows: [{ value: 3 }],
    },
  };
  const validated = validateDefinition(definition("site-a", "defaults", name, binding.options), {
    siteIds: new Set(["site-a"]),
  });
  assert.deepEqual(validated.errors, []);
  assert.ok(validated.definition);
  const resolved = extensions.resolve(name, binding, validated.definition);
  assert.equal(parses, 1);
  assert.equal(resolved.ready, true);
  if (!resolved.ready) assert.fail("defaulted options should resolve");
  assert.deepEqual(resolved.options, {
    label: "saved",
    nested: { count: 2 },
    rows: [{ value: 3, enabled: true }],
  });
  assert.deepEqual(seen, [resolved.options]);
  for (const options of [
    { ...binding.options, label: " saved " },
    { ...binding.options, rows: [{ value: 3 }], extra: "obsolete" },
  ]) {
    const before: number = parses;
    const invalid = extensions.resolve(name, { ...binding, options }, validated.definition);
    assert.equal(parses, before + 1);
    assert.equal(invalid.ready, false);
  }
  assert.equal(seen.length, 1);
  const reattached = extensions.validateBindings(
    {
      ...validated.definition,
      operations: { [name]: binding },
    },
    { [name]: { ...binding, enabled: false } },
  );
  assert.deepEqual(reattached.errors, []);
  assert.deepEqual(reattached.operations[name]?.options, resolved.options);
});

test("unchanged options retain saved meaning when the contract major changes", () => {
  const name = "fixture.capped-seconds";
  const operation = packageFixture.operations.find((operation) => operation.name === name);
  assert.ok(operation);
  const extensions = new Extensions({
    providerPackages: [
      {
        ...packageFixture,
        operations: [{ ...operation, contractMajor: 2 }],
      },
    ],
  });
  const binding = { contractMajor: 1, enabled: false, options: { value: 43200 } };
  const validated = validateDefinition(
    definition("site-a", "major-change", name, binding.options),
    {
      siteIds: new Set(["site-a"]),
    },
  );
  const selectedBefore = selectedOptions.length;
  const changed = extensions.validateBindings(
    {
      ...validated.definition,
      operations: { [name]: { ...binding, enabled: true, contractMajor: 2 } },
    },
    { [name]: binding },
  );
  assert.deepEqual(changed.errors, [
    { path: `operations.${name}.options`, rule: "stable-json-options" },
  ]);
  assert.equal(selectedOptions.length, selectedBefore);
});

test("raw and helper-built selectors reject invalid descriptors at installation", () => {
  const descriptor = {
    name: "selector.read",
    contractMajor: 1,
    description: "Select a fixture destination.",
    options: z.strictObject({ site: z.string() }),
    input: z.strictObject({}),
    output: z.strictObject({}),
    example: {},
    requiredApiHosts(options: { site: string }) {
      return [`https://provider.example.test/${options.site}`];
    },
    async run() {
      return {};
    },
  };
  for (const requiredApiHosts of [false, [], "invalid", null]) {
    const invalid = { ...descriptor, requiredApiHosts } as unknown as typeof descriptor;
    for (const operation of [invalid, defineOperation(invalid)]) {
      assert.throws(
        () =>
          new Extensions({
            providerPackages: [
              {
                id: "selector",
                version: "1.0.0",
                apiMajor: 1,
                operations: [operation],
              },
            ],
          }),
        /Invalid provider operation descriptor: selector.read/,
      );
    }
  }
});

test("raw and helper-built selectors retain their descriptor receiver and parsed options", () => {
  const descriptor = {
    name: "selector.read",
    contractMajor: 1,
    description: "Select a fixture destination using its descriptor.",
    requirements: { apiHosts: ["https://provider.example.test"] },
    options: z.strictObject({ site: z.string().default("reports") }),
    input: z.strictObject({}),
    output: z.strictObject({}),
    example: {},
    requiredApiHosts(options: { site: string }) {
      return [`${this.requirements.apiHosts[0]}/${options.site}`];
    },
    async run() {
      return {};
    },
  };
  for (const operation of [descriptor, defineOperation(descriptor)]) {
    const registry = new Extensions({
      providerPackages: [
        {
          id: "selector",
          version: "1.0.0",
          apiMajor: 1,
          operations: [operation],
        },
      ],
    });
    const validated = validateDefinition(
      {
        ...definition("site-a", "selector", operation.name, {}),
        apiHosts: ["https://provider.example.test"],
      },
      { siteIds: new Set(["site-a"]) },
    );
    assert.deepEqual(validated.errors, []);
    assert.ok(validated.definition);
    const binding = { contractMajor: 1, enabled: true, options: {} };
    assert.deepEqual(registry.validateBindings(validated.definition).errors, []);
    const resolved = registry.resolve(operation.name, binding, validated.definition);
    assert.equal(resolved.ready, true);
    if (!resolved.ready) assert.fail("selector should receive parsed options and its descriptor");
    assert.deepEqual(resolved.options, { site: "reports" });
    const otherHost = { ...validated.definition, apiHosts: ["https://other.example.test"] };
    assert.equal(registry.resolve(operation.name, binding, otherHost).ready, false);
  }
});

test("raw and helper-built class operations preserve prototype selectors and their receiver", async () => {
  class InstanceOperation {
    #path = "/reports";
    name = "instance.read";
    contractMajor = 1;
    description = "Select a destination with instance state.";
    options = z.strictObject({ site: z.url().default("https://new.example.test") });
    input = z.strictObject({});
    output = z.strictObject({ path: z.string() });
    example = {};
    requiredApiHosts(options: { site: string }) {
      return [new URL(this.#path, options.site).href];
    }
    async run() {
      return { path: this.#path };
    }
  }
  const descriptor = new InstanceOperation();
  for (const operation of [descriptor, defineOperation(descriptor)]) {
    const registry = new Extensions({
      providerPackages: [
        {
          id: "instance",
          version: "1.0.0",
          apiMajor: 1,
          operations: [operation],
        },
      ],
    });
    for (const [host, ready] of [
      ["https://old.example.test", false],
      ["https://new.example.test", true],
    ] as const) {
      const validated = validateDefinition(
        { ...definition("site-a", "instance", operation.name, {}), apiHosts: [host] },
        { siteIds: new Set(["site-a"]) },
      );
      assert.deepEqual(validated.errors, []);
      assert.ok(validated.definition);
      const binding = { contractMajor: 1, enabled: true, options: {} };
      assert.deepEqual(
        registry.validateBindings(validated.definition).errors,
        ready
          ? []
          : [{ path: `operations.${operation.name}`, rule: "operation-definition-requirements" }],
      );
      const resolved = registry.resolve(operation.name, binding, validated.definition);
      assert.equal(resolved.ready, ready);
      if (!resolved.ready) {
        assert.equal(resolved.reason, "definition-requirements");
        continue;
      }
      assert.deepEqual(resolved.options, { site: "https://new.example.test" });
      assert.deepEqual(
        await resolved.installed.operation.run({
          input: {},
          options: resolved.options,
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              assert.fail("fixture operation does not send");
            },
          },
        }),
        { path: "/reports" },
      );
    }
  }
});
