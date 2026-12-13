import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { newrelicProvider, newrelicRegions } from "../src/extensions/newrelic/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [newrelicProvider] });
const options = {
  accountId: 123,
  eventTypes: ["Transaction"],
  attributes: ["duration"],
  facets: ["appName"],
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const region of ["us", "eu", "jp"] as const)
  for (const descriptor of newrelicProvider.operations)
    test(`${region} ${descriptor.name} registered template`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(`../src/catalog/templates/newrelic-${region}-user-key.json`, import.meta.url),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: `nr-${region}` },
        { siteIds: new Set() },
      );
      assert.deepEqual(checked.errors, []);
      const definition = {
        ...checked.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition;
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options: { ...options, region } },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const result = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse({ ...options, region }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            assert.equal(
              destination(definition, req.path, req.host).url.href,
              `${newrelicRegions[region]}/graphql`,
            );
            const body = JSON.parse(req.body as string);
            assert.equal(body.variables.account, 123);
            assert.ok(!body.query.includes("mutation"));
            if (descriptor.name === "newrelic.nrql.aggregate")
              assert.match(body.query, /SINCE 1767225600000 UNTIL 1767229200000/);
            return response({
              data: {
                actor: {
                  account: { id: 123, name: "Account", nrql: { results: [{ measurement: 5 }] } },
                },
              },
            });
          },
        },
      });
      op.output.parse(result);
    });
test("regional binding validation and availability use the effective destination", () => {
  for (const definitionRegion of ["us", "eu", "jp"] as const) {
    const template = JSON.parse(
      readFileSync(
        new URL(
          `../src/catalog/templates/newrelic-${definitionRegion}-user-key.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const checked = validateDefinition(
      { ...template.definition, id: `nr-${definitionRegion}` },
      { siteIds: new Set() },
    );
    assert.deepEqual(checked.errors, []);
    const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
    for (const operation of newrelicProvider.operations) {
      for (const region of [undefined, "us", "eu", "jp"] as const) {
        const binding = {
          contractMajor: 1,
          enabled: true,
          options: { accountId: 123, ...(region ? { region } : {}) },
        };
        const compatible = (region ?? "us") === definitionRegion;
        const validated = registry.validateBindings({
          ...definition,
          operations: { [operation.name]: binding },
        });
        assert.deepEqual(
          validated.errors,
          compatible
            ? []
            : [{ path: `operations.${operation.name}`, rule: "operation-definition-requirements" }],
          `${operation.name}: ${definitionRegion} definition, ${region ?? "default"} region`,
        );
        const resolved = registry.resolve(operation.name, binding, definition);
        assert.equal(resolved.ready, compatible);
        if (!resolved.ready) assert.equal(resolved.reason, "definition-requirements");
      }
    }
  }
});
const op = newrelicProvider.operations[1]!;
const run = (body: unknown, status = 200) =>
  op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("GraphQL errors, partial and absent data remain explicit", async () => {
  for (const [body, outcome] of [
    [{ errors: [{ message: "secret" }] }, "error"],
    [
      {
        data: { actor: { account: { id: 123, nrql: { results: [] } } } },
        errors: [{ message: "secret" }],
      },
      "partial",
    ],
  ] as const) {
    const result = op.output.parse(await run(body)) as { outcome: string };
    assert.equal(result.outcome, outcome);
    assert.ok(!JSON.stringify(result).includes("secret"));
  }
  await assert.rejects(() => run({}));
  await assert.rejects(() => run({ data: { actor: { account: { id: 999 } } } }));
  await assert.rejects(() => run({}, 429));
});
test("allowlists and bounded generated aggregate prevent raw query injection", async () => {
  assert.equal(
    op.input.safeParse({ ...(op.example as object), eventType: "Transaction; DELETE" }).success,
    false,
  );
  assert.equal(op.input.safeParse({ ...(op.example as object), query: "SELECT *" }).success, false);
  let calls = 0;
  await assert.rejects(() =>
    op.run({
      input: op.input.parse({ ...(op.example as object), eventType: "Log" }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({});
        },
      },
    }),
  );
  assert.equal(calls, 0);
});

test("a failed NRQL field retains confirmed account data as partial", async () => {
  const result = op.output.parse(
    await run({
      data: { actor: { account: { id: 123, name: "Reporting", nrql: null } } },
      errors: [{ message: "sensitive query", path: ["actor", "account", "nrql"] }],
    }),
  );
  assert.deepEqual(result, {
    httpStatus: 200,
    outcome: "partial",
    account: { id: 123, name: "Reporting" },
    results: [],
    errors: [{ message: "New Relic GraphQL request failed" }],
    limitReached: false,
  });
  const absent = op.output.parse(
    await run({
      data: { actor: { account: null } },
      errors: [{ message: "sensitive query" }],
    }),
  );
  assert.partialDeepStrictEqual(absent, { outcome: "error", account: null });
  await assert.rejects(() => run({ data: { actor: { account: { id: 123, nrql: null } } } }), {
    code: "newrelic-missing-data",
  });
  await assert.rejects(
    () =>
      run({
        data: { actor: { account: { id: 999, nrql: null } } },
        errors: [{ message: "sensitive query" }],
      }),
    { code: "newrelic-account-mismatch" },
  );
});
