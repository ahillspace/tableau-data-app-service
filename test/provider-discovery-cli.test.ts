import assert from "node:assert/strict";
import test from "node:test";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import { githubProvider } from "../src/extensions/github/operations.ts";
import { slackProvider } from "../src/extensions/slack/operations.ts";
import { intakeFixture } from "./support/intake.ts";

test("an operator can inspect templates, installed packages and a single Slack capability and manage individual bindings through the CLI", async (t) => {
  const f = await intakeFixture(false, [slackProvider, githubProvider]);
  t.after(() => f.close());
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
    open: async () => assert.fail("discovery must not open a browser"),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  };
  async function run(...args: string[]) {
    out.length = 0;
    err.length = 0;
    const rc = await tdas(args, deps);
    assert.equal(rc, 0, err.join("\n"));
    return JSON.parse(out.join("\n"));
  }
  const catalog = await run("catalog", "list");
  assert.ok(catalog.templates.some((x: { id: string }) => x.id === "slack-commands"));
  assert.equal(catalog.templates[0].definition, undefined);
  const template = await run("catalog", "show", "slack-commands");
  assert.equal(template.id, "slack-commands");
  assert.equal(template.definition.webhook.verification.kind, "hmac");
  const packages = await run("packages", "list");
  assert.deepEqual(packages.packages, [
    { id: "slack", version: slackProvider.version },
    { id: "github", version: githubProvider.version },
  ]);
  const firstPage = await run("packages", "search", "--limit", "1");
  assert.equal(firstPage.total, slackProvider.operations.length + githubProvider.operations.length);
  assert.equal(firstPage.operations.length, 1);
  assert.equal(firstPage.nextAfter, firstPage.operations[0].name);
  const nextPage = await run("packages", "search", "--limit", "2", "--after", firstPage.nextAfter);
  assert.equal(nextPage.operations.length, 2);
  assert.ok(nextPage.operations.every((row: { name: string }) => row.name > firstPage.nextAfter));
  const unique = await run("packages", "search", "admin.analytics.get-file");
  assert.deepEqual(
    unique.operations.map((r: { name: string }) => r.name),
    ["slack.admin.analytics.get-file"],
  );
  assert.equal(unique.nextAfter, null);
  assert.equal((await run("packages", "search", "chat.post-message")).total, 0);
  const blank = await run("packages", "search", "zz-no-such-operation-zz");
  assert.deepEqual(blank, { total: 0, operations: [], nextAfter: null });
  for (const search of ["limit=101", "after=https%3A%2F%2Fexample.test", "q=" + "a".repeat(161)])
    assert.equal((await f.call("/v1/admin/provider-operations?" + search)).status, 400);
  const pack = await run("packages", "show", "slack");
  assert.equal(pack.operations.length, slackProvider.operations.length);
  const summaries = await run("packages", "operations", "slack", "ADMIN", "analytics");
  assert.equal(summaries.id, "slack");
  assert.deepEqual(
    summaries.operations.map((row: { name: string }) => row.name),
    ["slack.admin.analytics.get-file"],
  );
  assert.deepEqual(Object.keys(summaries.operations[0]).sort(), [
    "contractMajor",
    "description",
    "name",
  ]);
  assert.equal(
    (await run("packages", "operations", "slack")).operations.length,
    pack.operations.length,
  );
  assert.deepEqual(
    (await run("packages", "operations", "slack", "no-such-capability-xyz")).operations,
    [],
  );
  assert.equal((await f.call("/v1/admin/packages/absent/operations")).status, 404);
  const name = "slack.admin.analytics.get-file";
  const contract = await run("packages", "operation", name);
  assert.deepEqual(
    contract,
    pack.operations.find((item: { name: string }) => item.name === name),
  );
  assert.equal(await tdas(["packages", "operation", "slack.unavailable"], deps), 1);
  for (const suffix of ["", "/operations", "/operations/" + name])
    assert.equal((await f.call("/v1/admin/packages/slack.admin" + suffix)).status, 404);
  assert.equal((await f.call("/v1/admin/packages/github/operations/" + name)).status, 404);
  assert.equal((await f.call("/v1/admin/packages/slack/operations/github.issues.get")).status, 404);
  assert.equal((await f.call("/v1/admin/catalog/missing")).status, 404);
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "workspace-chat",
      displayName: "Workspace chat",
      enabled: true,
      ownership: "shared",
      authentication: { method: "static" },
      scopes: [],
      apiHosts: ["https://slack.com/api"],
      credentialPlacement: { kind: "bearer" },
      audience: [f.siteId],
      operations: {},
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const id = "workspace-chat";
  const first = await run("definitions", "bind", id, name);
  const binding = { contractMajor: contract.contractMajor, enabled: true, options: {} };
  assert.deepEqual(first.definition.operations, { [name]: binding });
  const repeated = await run("definitions", "bind", id, name);
  assert.equal(first.definition.version, repeated.definition.version);
  const next = "slack.slack-lists.download.start";
  const second = await run("definitions", "bind", id, next);
  assert.deepEqual(second.definition.operations, { [name]: binding, [next]: binding });
  assert.equal(await tdas(["definitions", "bind", id, "slack.unavailable"], deps), 1);
  const detached = await run("definitions", "unbind", id, name);
  assert.deepEqual(detached.definition.operations, { [next]: binding });
  assert.equal(
    (await run("definitions", "unbind", id, name)).definition.version,
    detached.definition.version,
  );
  const raced = {
    ...deps,
    fetch: (async (input, init) => {
      if (init?.method === "PATCH") {
        const other = await f.call("/v1/admin/definitions/" + id, {
          method: "PATCH",
          body: {
            expectedVersion: detached.definition.version,
            displayName: "Changed concurrently",
          },
        });
        assert.equal(other.status, 200);
      }
      return fetch(input, init);
    }) as typeof fetch,
  };
  assert.equal(await tdas(["definitions", "unbind", id, next], raced), 1);
  assert.match(err.join("\n"), /definition-conflict/);
  const afterRace = await run("definitions", "show", id);
  assert.deepEqual(afterRace.definition.operations, { [next]: binding });
  assert.equal(afterRace.definition.displayName, "Changed concurrently");
  for (const path of [
    "/v1/admin/packages",
    "/v1/admin/packages/slack/operations?q=analytics",
    "/v1/admin/provider-operations?q=analytics",
    "/v1/admin/catalog/slack-commands",
    "/v1/admin/packages/slack/operations/" + name,
  ]) {
    assert.equal((await fetch(f.origin + path)).status, 401);
    assert.equal((await f.call(path, { bearer: f.app.bearer })).status, 403);
  }
});
