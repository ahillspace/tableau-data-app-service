import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { argocdProvider } from "../src/extensions/argocd/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/argocd-api-token.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [argocdProvider] });
const options = {
  apiBase: "https://tenant.invalid/api/v1",
  project: "business",
  appNamespace: "argocd",
  applicationNames: ["example"],
};
const app = {
  metadata: { name: "example", namespace: "argocd", annotations: { secret: "value" } },
  spec: {
    project: "business",
    source: { helm: { parameters: [{ name: "secret", value: "hidden" }] } },
  },
  status: {
    health: { status: "Healthy", message: "secret" },
    sync: { status: "Synced", revision: "abc" },
    operationState: { phase: "Succeeded", message: "secret", operation: { sync: {} } },
    resources: [{ kind: "Secret" }],
  },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of argocdProvider.operations)
  test(`${descriptor.name} registered projected status wire`, async () => {
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options },
      definition,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    const result = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const url = destination(definition, req.path, req.host).url;
          assert.equal(url.searchParams.get("project"), "business");
          assert.equal(url.searchParams.get("appNamespace"), "argocd");
          assert.equal(url.searchParams.has("refresh"), false);
          assert.equal(req.method, "GET");
          return response(descriptor.name.endsWith("get") ? app : { items: [app] });
        },
      },
    });
    op.output.parse(result);
    for (const value of ["secret", "hidden", "Secret", "annotations", "helm"])
      assert.ok(!JSON.stringify(result).includes(value));
  });
const op = argocdProvider.operations[0]!;
const run = (body: unknown, status = 200) =>
  op.run({
    input: op.input.parse({}),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("fixed namespace/project/app boundaries and page cap fail closed", async () => {
  for (const body of [
    { items: [{ ...app, spec: { project: "other" } }] },
    { items: [{ ...app, metadata: { name: "example", namespace: "other" } }] },
    { items: Array(101).fill(app) },
    {},
  ])
    await assert.rejects(() => run(body));
  await assert.rejects(() => run({}, 403));
  await assert.rejects(() => run({}, 429));
});
test("empty applications are valid without health inference", async () => {
  const result = op.output.parse(await run({ items: [] }));
  assert.deepEqual(result, { httpStatus: 200, applications: [] });
  assert.equal(op.input.safeParse({ refresh: "hard" }).success, false);
  assert.equal(
    op.options.safeParse({ ...options, apiBase: "https://user:secret@tenant.invalid/api/v1" })
      .success,
    false,
  );
});
