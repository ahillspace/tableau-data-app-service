import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { linearProvider } from "../src/extensions/linear/operations.ts";
import { linearResourceOperations } from "../src/extensions/linear/resources.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/linear-api-key.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "linear-depth-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [linearProvider] });
function op(name: string) {
  const r = registry.resolve(
    `linear.${name}`,
    { contractMajor: 1, enabled: true, options: {} },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
test("Linear issue history uses a variable ID and paginates recorded change fields without nested explosions", async () => {
  const o = op("issues.history");
  const data = {
    issue: {
      id: "issue-id",
      history: {
        nodes: [
          {
            id: "history-id",
            fromStateId: null,
            toStateId: "done",
            fromPriority: null,
            toPriority: 1,
            addedLabelIds: ["label"],
            removedLabelIds: null,
            actor: null,
            updatedDescription: true,
          },
        ],
        pageInfo: { hasNextPage: true, endCursor: "opaque:+&" },
      },
    },
  };
  const result = await o.run({
    input: o.input.parse({ id: "issue-id", first: 2, after: "opaque:before" }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const body = JSON.parse(req.body as string);
        assert.match(body.query, /history\(first: \$first, after: \$after\)/);
        assert.ok(body.query.includes("addedLabelIds removedLabelIds"));
        assert.ok(!body.query.includes("actor { id name email"));
        assert.equal(body.variables.after, "opaque:before");
        assert.equal(body.variables.id, "issue-id");
        return response({ data });
      },
    },
  });
  assert.deepEqual((result as { data: unknown }).data, data);
  assert.equal((result as { outcome: string }).outcome, "success");
});
test("Linear label team filtering maps typed input into GraphQL variables", async () => {
  const o = op("labels.list");
  await o.run({
    input: o.input.parse({ teamId: "team-id", includeArchived: true, after: "opaque" }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const body = JSON.parse(req.body as string);
        assert.deepEqual(body.variables, {
          first: 25,
          after: "opaque",
          includeArchived: true,
          filter: { team: { id: { eq: "team-id" } } },
        });
        assert.equal(body.variables.teamId, undefined);
        return response({
          data: { issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        });
      },
    },
  });
});
test("Linear comments retain confirmed data with safe partial errors", async () => {
  const o = op("comments.list");
  const data = {
    issue: {
      id: "issue-id",
      comments: {
        nodes: [{ id: "comment-id", body: "Report reviewed", parent: null, user: null }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };
  const result = await o.run({
    input: o.input.parse(o.example),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({
          data,
          errors: [
            {
              message: "secret access detail",
              path: ["issue", "comments", "nodes", 0, "user"],
              extensions: { code: "FORBIDDEN", secret: "hidden" },
            },
          ],
        });
      },
    },
  });
  assert.equal((result as { outcome: string }).outcome, "partial");
  assert.deepEqual((result as { data: unknown }).data, data);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});
test("Linear no-data GraphQL error and HTTP400 rate limit remain explicit", async () => {
  const o = op("projects.milestones");
  for (const status of [200, 400]) {
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response(
            {
              errors: [
                {
                  message: "private",
                  extensions: { code: status === 400 ? "RATELIMITED" : "FORBIDDEN" },
                },
              ],
            },
            status,
          );
        },
      },
    });
    assert.equal((result as { outcome: string }).outcome, "error");
    assert.equal((result as { httpStatus: number }).httpStatus, status);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("private"), false);
  }
});
test("all depth operations are bounded reads and nested collections expose pageInfo", () => {
  for (const descriptor of linearResourceOperations) {
    const input = descriptor.input.parse(descriptor.example) as { first?: number };
    if (input.first !== undefined) {
      assert.equal(input.first, 25);
      assert.equal(
        descriptor.input.safeParse({ ...(descriptor.example as object), first: 101 }).success,
        false,
      );
    }
    assert.ok(!descriptor.name.endsWith(".create"));
  }
  assert.equal(op("issues.history").input.safeParse({ id: "issue", first: 0 }).success, false);
});
