import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition, OperationBinding } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { builtInProviders } from "../src/extensions/builtins.ts";
import { destination } from "../src/router/router.ts";
import { intakeFixture } from "./support/intake.ts";

const families = [
  "honeycomb",
  "grafana",
  "google-merchant",
  "google-play-reporting",
  "groq",
  "brevo",
];
const fixedFamilies = new Set(["brevo", "google-merchant", "google-play-reporting", "groq"]);
const providers = builtInProviders.filter((provider) => families.includes(provider.id));
function configuration(family: string, name: string) {
  const templateIds: Record<string, string> = {
    honeycomb: "honeycomb-eu-configuration-key",
    "google-merchant": "google-merchant-oauth",
    brevo: "brevo-api-key",
  };
  const template = JSON.parse(
    readFileSync(
      new URL(`../src/catalog/templates/${templateIds[family] ?? family}.json`, import.meta.url),
      "utf8",
    ),
  );
  let selected: string;
  let excluded: string;
  let options: OperationBinding["options"];
  switch (family) {
    case "brevo":
      selected = "https://api.brevo.com/v3";
      excluded = "https://api.brevo.com/v2";
      options = {};
      break;
    case "honeycomb":
      selected = "https://api.honeycomb.io/1";
      excluded = "https://api.eu1.honeycomb.io/1";
      options = { dataset: "reports" };
      break;
    case "grafana":
      selected = "https://grafana.invalid";
      excluded = `${selected}/monitoring`;
      options = {
        apiBase: selected,
        ...(name.includes("datasources") ? {} : { namespace: "default" }),
      };
      break;
    case "google-merchant": {
      const product = "https://merchantapi.googleapis.com/products/v1/accounts";
      const report = "https://merchantapi.googleapis.com/reports/v1/accounts";
      selected = name.endsWith("performance.daily") ? report : product;
      excluded = selected === product ? report : product;
      options = { accountId: "123" };
      break;
    }
    case "google-play-reporting":
      selected = "https://playdeveloperreporting.googleapis.com/v1beta1";
      excluded = "https://playdeveloperreporting.googleapis.com/v1";
      options = { packageName: "com.example.report" };
      break;
    case "groq": {
      const chat = "https://api.groq.com/openai/v1/chat/completions";
      const models = "https://api.groq.com/openai/v1/models";
      selected = name.endsWith("models.list") ? models : chat;
      excluded = selected === chat ? models : chat;
      options = { models: ["llama-3.1-8b-instant"] };
      break;
    }
    default:
      assert.fail(`Missing destination fixture for ${family}`);
  }
  return { template, selected, excluded, options };
}
function definition(raw: unknown): ConnectionDefinition {
  const checked = validateDefinition(raw, { siteIds: new Set() });
  assert.deepEqual(checked.errors, []);
  return { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
}

for (const provider of providers)
  test(`${provider.id} bindings reject excluded destinations and resolve compatible selected or parent bases`, async () => {
    const extensions = new Extensions({ providerPackages: [provider] });
    for (const operation of provider.operations) {
      const { template, selected, excluded, options } = configuration(provider.id, operation.name);
      if (fixedFamilies.has(provider.id))
        assert.deepEqual(
          extensions.operationContract(provider.id, operation.name)?.requirements?.apiHosts,
          [selected],
          operation.name,
        );
      const binding: OperationBinding = { contractMajor: 1, enabled: true, options };
      const incompatible = definition({
        ...template.definition,
        id: "reporting",
        apiHosts: [excluded],
        operations: { [operation.name]: binding },
      });
      assert.deepEqual(extensions.validateBindings(incompatible).errors, [
        { path: `operations.${operation.name}`, rule: "operation-definition-requirements" },
      ]);
      const resolved = extensions.resolve(operation.name, binding, incompatible);
      assert.equal(resolved.ready, false);
      if (!resolved.ready) assert.equal(resolved.reason, "definition-requirements");
      assert.deepEqual(
        extensions.validateBindings(
          { ...incompatible, displayName: "Renamed" },
          incompatible.operations,
        ).errors,
        [],
      );
      assert.deepEqual(
        extensions.validateBindings(
          { ...incompatible, operations: { [operation.name]: { ...binding, enabled: false } } },
          incompatible.operations,
        ).errors,
        [],
      );
      assert.deepEqual(
        extensions.validateBindings({ ...incompatible, operations: {} }, incompatible.operations)
          .errors,
        [],
      );
      for (const host of [selected, new URL(selected).origin]) {
        const compatible = { ...incompatible, apiHosts: [host] };
        assert.deepEqual(extensions.validateBindings(compatible).errors, []);
        const ready = extensions.resolve(operation.name, binding, compatible);
        assert.ok(ready.ready, operation.name);
        const stop = new Error("captured selected destination");
        let calls = 0;
        await assert.rejects(
          operation.run({
            input: operation.input.parse(operation.example),
            options: ready.options,
            signal: AbortSignal.timeout(1000),
            upstream: {
              async request(request) {
                calls++;
                assert.equal(request.host, selected);
                destination(compatible, request.path, request.host);
                throw stop;
              },
            },
          }),
          (error) => error === stop,
        );
        assert.equal(calls, 1);
      }
      if (provider.id === "honeycomb" || provider.id === "grafana") {
        const matching = {
          ...binding,
          options: {
            ...options,
            ...(provider.id === "honeycomb" ? { region: "eu" } : { apiBase: excluded }),
          },
        };
        assert.deepEqual(
          extensions.validateBindings({
            ...incompatible,
            operations: { [operation.name]: matching },
          }).errors,
          [],
        );
        assert.ok(extensions.resolve(operation.name, matching, incompatible).ready);
      }
    }
  });

test("operator binding writes and discovery agree about excluded destinations across provider packages", async (t) => {
  const f = await intakeFixture(false, providers);
  t.after(() => f.close());
  const operatorDiscovery = await f.call("/v1/discovery");
  assert.equal(operatorDiscovery.status, 200);
  const installed = (await operatorDiscovery.json()).operator.packages;
  for (const provider of providers.filter((provider) => fixedFamilies.has(provider.id))) {
    const link = installed.find((entry: { id: string }) => entry.id === provider.id).href;
    const response = await f.call(link);
    assert.equal(response.status, 200);
    const pack = await response.json();
    for (const operation of provider.operations) {
      const { selected } = configuration(provider.id, operation.name);
      assert.deepEqual(
        pack.operations.find((entry: { name: string }) => entry.name === operation.name)
          .requirements.apiHosts,
        [selected],
      );
      const detail = await f.call(`${link}/operations/${operation.name}`);
      assert.equal(detail.status, 200);
      assert.deepEqual((await detail.json()).requirements.apiHosts, [selected]);
    }
  }
  const expected: { id: string; name: string }[] = [];
  for (const provider of providers)
    for (const [index, operation] of provider.operations.entries()) {
      const { template, excluded, options } = configuration(provider.id, operation.name);
      const id = `${provider.id}-${index}`;
      const created = await f.call("/v1/admin/definitions", {
        body: {
          ...template.definition,
          id,
          audience: [f.siteId],
          apiHosts: [excluded],
          operations: {},
        },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const binding = { contractMajor: 1, enabled: true, options };
      const attach = await f.call(`/v1/admin/definitions/${id}`, {
        method: "PATCH",
        body: { expectedVersion: 1, operations: { [operation.name]: binding } },
      });
      assert.equal(attach.status, 400, await attach.clone().text());
      assert.ok(
        (await attach.json()).error.fields.some(
          (field: { path: string; rule: string }) =>
            field.path === `operations.${operation.name}` &&
            field.rule === "operation-definition-requirements",
        ),
      );
      const stored = await f.db
        .selectFrom("definitions")
        .select("configuration")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      await f.db
        .updateTable("definitions")
        .set({
          configuration: JSON.stringify({
            ...stored.configuration,
            operations: { [operation.name]: binding },
          }),
        })
        .where("id", "=", id)
        .execute();
      expected.push({ id, name: operation.name });
    }
  const discovery = await f.call("/v1/discovery", { bearer: f.app.bearer });
  assert.equal(discovery.status, 200);
  const view = await discovery.json();
  for (const { id, name } of expected) {
    const operation = view.providers
      .find((provider: { id: string }) => provider.id === id)
      .operations.find((operation: { name: string }) => operation.name === name);
    assert.equal(operation.state, "unavailable", name);
    assert.equal(operation.reason, "definition-requirements", name);
    const renamed = await f.call(`/v1/admin/definitions/${id}`, {
      method: "PATCH",
      body: { expectedVersion: 1, displayName: "Renamed" },
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const detached = await f.call(`/v1/admin/definitions/${id}`, {
      method: "PATCH",
      body: { expectedVersion: 2, operations: {} },
    });
    assert.equal(detached.status, 200, await detached.clone().text());
    assert.deepEqual((await detached.json()).definition.operations, {});
  }
});
