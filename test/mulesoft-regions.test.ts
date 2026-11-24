import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { mulesoftProvider } from "../src/extensions/mulesoft/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [mulesoftProvider] });
const deployment = {
  id: "deployment-id",
  name: "App",
  status: "STARTED",
  target: { provider: "MC", replicas: 2, deploymentSettings: { password: "secret" } },
  application: {
    status: "RUNNING",
    configuration: { password: "secret" },
    ref: { artifactId: "app", version: "1.0.0" },
  },
  replicas: [{ id: "replica1", state: "STARTED", reason: "secret" }],
};
const fixtures: Record<string, unknown> = {
  "organizations.get": { id: "org-id", name: "Org" },
  "environments.list": { data: [], total: 0 },
  "apis.get": { organizationId: "org-id", environmentId: "env-id" },
  "apis.list": { assets: [], total: 0 },
  "cloudhub.applications.get": {
    domain: "example-app",
    status: "STARTED",
    properties: { password: "secret" },
  },
  "cloudhub.applications.list": [],
  "cloudhub.schedules.list": [],
  "monitoring.metrics.list": [{ name: "mulesoft.app.inbound" }],
  "monitoring.metrics.describe": { name: "mulesoft.api.summary", attributes: [], measurements: [] },
  "monitoring.metrics.query": { data: [{ timestamp: 1767225600000, value: 1 }] },
  "cloudhub2.deployments.list": { items: [deployment], total: 1 },
  "cloudhub2.deployments.get": deployment,
  "cloudhub2.alerts.history": {
    total: 1,
    data: [
      {
        triggeredAt: 1767225600000,
        severity: "ERROR",
        context: { password: "secret" },
        actions: [{ recipient: "secret" }],
      },
    ],
  },
  "apis.policies.list": [
    { id: 1, disabled: false, assetId: "policy", configurationData: { password: "secret" } },
  ],
  "apis.contracts.list": {
    total: 1,
    contracts: [
      {
        id: 1,
        status: "APPROVED",
        application: { id: 1, name: "App", clientSecret: "secret" },
        tier: { id: 1, name: "Default" },
        redirectUri: "secret",
      },
    ],
  },
};
function definition(templateId: string) {
  const t = JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${templateId}.json`, import.meta.url), "utf8"),
  );
  const checked = validateDefinition({ ...t.definition, id: templateId }, { siteIds: new Set() });
  assert.deepEqual(checked.errors, []);
  return { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const added = mulesoftProvider.operations.filter(
  (o) =>
    o.name.startsWith("mulesoft.eu.") ||
    o.name.startsWith("mulesoft.cloudhub2.") ||
    ["mulesoft.apis.policies.list", "mulesoft.apis.contracts.list"].includes(o.name),
);
for (const descriptor of added)
  test(`${descriptor.name} exact regional template and secret-free report`, async () => {
    const eu = descriptor.name.startsWith("mulesoft.eu.");
    const key = descriptor.name.replace(/^mulesoft\.(?:eu\.)?/, "");
    const template = key.startsWith("cloudhub2.")
      ? `mulesoft-runtime-${eu ? "eu" : "us"}`
      : key.startsWith("monitoring.")
        ? `mulesoft-monitoring${eu ? "-eu" : ""}`
        : `mulesoft-platform${eu ? "-eu" : ""}`;
    const def = definition(template);
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options: {} },
      def,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    const value = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const url = destination(def, req.path, req.host).url;
          assert.equal(
            url.origin,
            eu ? "https://eu1.anypoint.mulesoft.com" : "https://anypoint.mulesoft.com",
          );
          if (key === "apis.policies.list") assert.equal(url.searchParams.get("fullInfo"), "false");
          if (key === "apis.contracts.list")
            assert.equal(url.searchParams.get("includeExtraRedirections"), "false");
          if (key.startsWith("cloudhub2."))
            assert.ok(
              url.pathname.includes(
                "/amc/application-manager/api/v2/organizations/org-id/environments/env-id/",
              ),
            );
          return response(fixtures[key]);
        },
      },
    });
    op.output.parse(value);
    assert.ok(!JSON.stringify(value).includes("secret"));
  });
test("US/EU and Monitoring/platform/Runtime readiness remain isolated", () => {
  for (const [operation, template] of [
    ["mulesoft.eu.apis.list", "mulesoft-platform"],
    ["mulesoft.apis.list", "mulesoft-platform-eu"],
    ["mulesoft.cloudhub2.deployments.get", "mulesoft-platform"],
    ["mulesoft.eu.monitoring.metrics.query", "mulesoft-platform-eu"],
  ])
    assert.equal(
      registry.resolve(
        operation!,
        { contractMajor: 1, enabled: true, options: {} },
        definition(template!),
      ).ready,
      false,
    );
});
test("EU monitoring continuation must retain exact EU route and advance offset", async () => {
  const op = mulesoftProvider.operations.find(
    (o) => o.name === "mulesoft.eu.monitoring.metrics.query",
  )!;
  for (const [next, valid] of [
    ["https://eu1.anypoint.mulesoft.com/observability/api/v1/metrics:search?offset=500", true],
    ["https://anypoint.mulesoft.com/observability/api/v1/metrics:search?offset=500", false],
    ["https://evil.invalid/metrics:search?offset=500", false],
  ] as const) {
    const invoke = () =>
      op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response({ data: [], metadata: { pagination: { next } } });
          },
        },
      });
    if (valid) {
      const r = op.output.parse(await invoke()) as { nextOffset: number };
      assert.equal(r.nextOffset, 500);
    } else await assert.rejects(invoke);
  }
});
test("new runtime metadata rejects oversize and malformed/status failures without replay", async () => {
  const op = mulesoftProvider.operations.find(
    (o) => o.name === "mulesoft.cloudhub2.deployments.list",
  )!;
  for (const [body, status] of [
    [{ items: Array(201).fill(deployment), total: 201 }, 200],
    [{}, 200],
    [{ password: "secret" }, 403],
    [{}, 429],
  ] as const) {
    let count = 0;
    await assert.rejects(() =>
      op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return response(body, status);
          },
        },
      }),
    );
    assert.equal(count, 1);
  }
});
