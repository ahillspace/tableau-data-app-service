import assert from "node:assert/strict";
import test from "node:test";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import { slackProvider } from "../src/extensions/slack/operations.ts";
import { intakeFixture } from "./support/intake.ts";

test("an operator can inspect templates, installed packages and a single Slack capability from the CLI before binding", async (t) => {
  const f = await intakeFixture(false, [slackProvider]);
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
  assert.deepEqual(packages.packages, [{ id: "slack", version: slackProvider.version }]);
  const pack = await run("packages", "show", "slack");
  assert.equal(pack.operations.length, slackProvider.operations.length);
  const name = "slack.chat.post-message";
  const contract = await run("packages", "operation", name);
  assert.deepEqual(
    contract,
    pack.operations.find((item: { name: string }) => item.name === name),
  );
  assert.equal(await tdas(["packages", "operation", "slack.unavailable"], deps), 1);
  assert.equal((await f.call("/v1/admin/packages/slack/operations/github.issues.get")).status, 404);
  assert.equal((await f.call("/v1/admin/catalog/missing")).status, 404);
  for (const path of [
    "/v1/admin/packages",
    "/v1/admin/catalog/slack-commands",
    "/v1/admin/packages/slack/operations/" + name,
  ]) {
    assert.equal((await fetch(f.origin + path)).status, 401);
    assert.equal((await f.call(path, { bearer: f.app.bearer })).status, 403);
  }
});
