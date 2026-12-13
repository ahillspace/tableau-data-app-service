import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { builtInProviders } from "../src/extensions/builtins.ts";
import { intakeFixture } from "./support/intake.ts";

const configurations = {
  "aws-athena": {
    region: "us-east-1",
    workgroup: "reporting",
    catalog: "AwsDataCatalog",
    database: "analytics",
    queryExecutionIds: ["11111111-1111-4111-8111-111111111111"],
  },
  "aws-cloudwatch-logs": {
    region: "us-east-1",
    logGroupName: "/reports/service",
    logStreamNames: ["reporting"],
    fields: ["service", "duration"],
  },
  "aws-dynamodb": {
    region: "us-east-1",
    tableName: "reports",
    partitionKey: { name: "tenant", value: "customer" },
    sortKey: { name: "report" },
    projection: ["tenant", "report", "amount", "details"],
  },
  "aws-glue": {
    region: "us-east-1",
    catalogId: "123456789012",
    database: "analytics",
    jobName: "reporting-job",
    qualityTable: "reporting",
  },
  "aws-redshift-data": {
    region: "us-east-1",
    target: { kind: "workgroup", name: "reporting" },
    database: "analytics",
    schema: "reporting",
    statementIds: ["00000000-0000-0000-0000-000000000001"],
    maxRows: 10,
    maxColumns: 10,
  },
};
const registry = new Extensions({ providerPackages: builtInProviders });
for (const [family, options] of Object.entries(configurations))
  test(`${family} bindings match their selected and signing regions`, () => {
    const template = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${family}.json`, import.meta.url), "utf8"),
    );
    const definition = {
      ...definitionTemplateSchema.parse(template.definition),
      id: family,
      version: 1,
      generation: 1,
    } as ConnectionDefinition;
    const provider = builtInProviders.find((provider) => provider.id === family)!;
    for (const operation of provider.operations) {
      const binding = {
        contractMajor: 1,
        enabled: true,
        options: { ...options, region: "eu-west-1" },
      };
      const candidate = { ...definition, operations: { [operation.name]: binding } };
      assert.deepEqual(
        registry.validateBindings(candidate).errors,
        [{ path: `operations.${operation.name}`, rule: "operation-definition-requirements" }],
        operation.name,
      );
      const resolved = registry.resolve(operation.name, binding, definition);
      assert.equal(resolved.ready, false, operation.name);
      if (!resolved.ready) assert.equal(resolved.reason, "definition-requirements");
      // A retained binding may be detached or left untouched during an unrelated edit.
      assert.deepEqual(registry.validateBindings(candidate, candidate.operations).errors, []);
      assert.deepEqual(
        registry.validateBindings(
          { ...candidate, operations: { [operation.name]: { ...binding, enabled: false } } },
          candidate.operations,
        ).errors,
        [],
      );
      const detached = { [operation.name]: { ...binding, enabled: false } };
      assert.equal(registry.validateBindings(candidate, detached).errors.length, 1);
      const matching = { ...binding, options };
      assert.deepEqual(
        registry.validateBindings(
          { ...candidate, operations: { [operation.name]: matching } },
          candidate.operations,
        ).errors,
        [],
      );
      assert.equal(registry.resolve(operation.name, matching, definition).ready, true);
      // Agreement with an allowed host alone must not mask a stale signing region.
      const staleSigning = {
        ...definition,
        apiHosts: definition.apiHosts.map((host) => host.replace("us-east-1", "eu-west-1")),
      };
      assert.equal(registry.resolve(operation.name, binding, staleSigning).ready, false);
    }
  });

test("Cost Explorer regionless options retain their existing contract", () => {
  const template = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/aws-cost-explorer.json", import.meta.url),
      "utf8",
    ),
  );
  const definition = {
    ...definitionTemplateSchema.parse(template.definition),
    id: "costs",
    version: 1,
    generation: 1,
  } as ConnectionDefinition;
  for (const operation of builtInProviders.find((provider) => provider.id === "aws-cost-explorer")!
    .operations) {
    const binding = {
      contractMajor: 1,
      enabled: true,
      options: { linkedAccountId: "123456789012" },
    };
    assert.deepEqual(
      registry.validateBindings({ ...definition, operations: { [operation.name]: binding } })
        .errors,
      [],
    );
    assert.equal(registry.resolve(operation.name, binding, definition).ready, true);
  }
});

test("regional bindings reject incompatible operator writes and block saved mismatches before dispatch", async (t) => {
  const f = await intakeFixture(
    false,
    builtInProviders.filter((provider) => provider.id in configurations),
  );
  t.after(() => f.close());
  t.mock.method(f.h.outbound, "request", async () =>
    assert.fail("unavailable operations must not send"),
  );
  for (const [family, options] of Object.entries(configurations)) {
    const template = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${family}.json`, import.meta.url), "utf8"),
    );
    const provider = builtInProviders.find((provider) => provider.id === family)!;
    const operations = Object.fromEntries(
      provider.operations.map((operation) => [
        operation.name,
        { contractMajor: 1, enabled: true, options },
      ]),
    );
    const wrong = Object.fromEntries(
      provider.operations.map((operation) => [
        operation.name,
        { contractMajor: 1, enabled: true, options: { ...options, region: "eu-west-1" } },
      ]),
    );
    const definition = { ...template.definition, id: family, audience: [f.siteId], operations };
    const createBad = await f.call("/v1/admin/definitions", {
      body: { ...definition, operations: wrong },
    });
    assert.equal(createBad.status, 400);
    const created = await f.call("/v1/admin/definitions", { body: definition });
    assert.equal(created.status, 201, await created.clone().text());
    let view = (await created.json()).definition;
    const path = `/v1/admin/definitions/${family}`;
    const editBad = await f.call(path, {
      method: "PATCH",
      body: { expectedVersion: view.version, operations: wrong },
    });
    assert.equal(editBad.status, 400);
    // Model a binding saved by the earlier registry version.
    const row = await f.db
      .selectFrom("definitions")
      .select("configuration")
      .where("id", "=", family)
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("definitions")
      .set({ configuration: JSON.stringify({ ...row.configuration, operations: wrong }) })
      .where("id", "=", family)
      .execute();
    await f.c.definitions.current({ force: true });
    const discovery = await (await f.call("/v1/discovery", { bearer: f.app.bearer })).json();
    const listed = discovery.providers.find((item: { id: string }) => item.id === family);
    assert.equal(listed.operations.length, provider.operations.length);
    for (const operation of listed.operations) {
      assert.equal(operation.state, "unavailable");
      assert.equal(operation.reason, "definition-requirements");
      const invoked = await f.call(`/v1/capabilities/${family}/${operation.name}`, {
        bearer: f.app.bearer,
        body: { input: provider.operations.find((item) => item.name === operation.name)!.example },
      });
      assert.equal(invoked.status, 503);
      assert.equal((await invoked.json()).error.upstream, "not-sent");
    }
    const unrelated = await f.call(path, {
      method: "PATCH",
      body: { expectedVersion: view.version, displayName: "Regional reports" },
    });
    assert.equal(unrelated.status, 200);
    view = (await unrelated.json()).definition;
    const detached = Object.fromEntries(
      Object.entries(wrong).map(([name, binding]) => [name, { ...binding, enabled: false }]),
    );
    const detach = await f.call(path, {
      method: "PATCH",
      body: { expectedVersion: view.version, operations: detached },
    });
    assert.equal(detach.status, 200);
    view = (await detach.json()).definition;
    const reattach = await f.call(path, {
      method: "PATCH",
      body: { expectedVersion: view.version, operations: wrong },
    });
    assert.equal(reattach.status, 400);
    const repair = await f.call(path, {
      method: "PATCH",
      body: { expectedVersion: view.version, operations },
    });
    assert.equal(repair.status, 200, await repair.clone().text());
  }
});
