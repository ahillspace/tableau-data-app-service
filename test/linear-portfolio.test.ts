import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { linearProvider } from "../src/extensions/linear/operations.ts";
import { linearPortfolioOperations } from "../src/extensions/linear/portfolio.ts";

const registry = new Extensions({ providerPackages: [linearProvider] });
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const templateId of ["linear-api-key", "linear-oauth"])
  for (const descriptor of linearPortfolioOperations)
    test(`${templateId} ${descriptor.name} registered fixed GraphQL variables`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(`../src/catalog/templates/${templateId}.json`, import.meta.url),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: templateId },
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
        { contractMajor: 1, enabled: true, options: {} },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const value = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse({}),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            assert.equal(req.host, "https://api.linear.app");
            assert.equal(req.path, "/graphql");
            assert.equal(req.method, "POST");
            const body = JSON.parse(req.body as string);
            assert.match(body.query, /^query /);
            assert.ok(!body.query.includes("mutation"));
            if ("id" in body.variables)
              assert.equal(body.variables.id, (op.example as { id: string }).id);
            if (body.query.includes("$includeBody"))
              assert.equal(body.variables.includeBody, false);
            return response({
              data: {
                report: { id: "id", nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            });
          },
        },
      });
      op.output.parse(value);
    });
test("portfolio cursors/body opt-in and relation directions remain explicit", async () => {
  for (const [name, inputs, needle] of [
    [
      "projects.updates",
      { id: "project-id", after: "opaque:+&", first: 2, includeBody: true },
      "projectUpdates",
    ],
    ["issues.relations", { id: "issue-id", first: 2 }, " relations("],
    ["issues.inverse-relations", { id: "issue-id", first: 2 }, " inverseRelations("],
  ] as const) {
    const op = linearPortfolioOperations.find((o) => o.name === `linear.${name}`)!;
    await op.run({
      input: op.input.parse(inputs),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const body = JSON.parse(req.body as string);
          assert.ok(body.query.includes(needle));
          assert.equal(body.variables.first, 2);
          if (name === "projects.updates") {
            assert.equal(body.variables.after, "opaque:+&");
            assert.equal(body.variables.includeBody, true);
          }
          return response({ data: { report: {} } });
        },
      },
    });
    assert.equal(op.input.safeParse({ ...inputs, first: 101 }).success, false);
  }
});
test("initiative permission errors and partial results are never plain success", async () => {
  const op = linearPortfolioOperations[0]!;
  for (const [body, outcome] of [
    [{ errors: [{ message: "secret", extensions: { code: "FORBIDDEN" } }] }, "error"],
    [
      {
        data: { initiatives: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        errors: [{ message: "secret" }],
      },
      "partial",
    ],
  ] as const) {
    const value = op.output.parse(
      await op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response(body);
          },
        },
      }),
    ) as { outcome: string };
    assert.equal(value.outcome, outcome);
    assert.ok(!JSON.stringify(value).includes("secret"));
  }
});
