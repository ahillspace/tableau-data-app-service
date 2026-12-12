import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import { DEPLOYMENT } from "./support/identity.ts";
import { intakeFixture } from "./support/intake.ts";

async function cliFixture(t: TestContext) {
  const f = await intakeFixture();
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
    open: async () => assert.fail("unexpected browser"),
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  async function invoke(...args: string[]) {
    out.length = 0;
    err.length = 0;
    const code = await tdas(args, deps);
    return {
      code,
      body: out.length ? JSON.parse(out.join("\n")) : undefined,
      error: err.join("\n"),
    };
  }
  async function run(...args: string[]) {
    const result = await invoke(...args);
    assert.equal(result.code, 0, result.error);
    return result.body;
  }
  async function create(id: string) {
    const response = await f.call("/v1/admin/definitions", {
      body: {
        id,
        displayName: id,
        ownership: "shared",
        authentication: { method: "static" },
        apiHosts: ["https://provider.test"],
        audience: [f.siteId],
      },
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).definition;
  }
  return { f, invoke, run, create };
}

test("CLI audience flags reject malformed replacement audiences without saving other changes", async (t) => {
  const { f, invoke, run, create } = await cliFixture(t);
  const dir = await mkdtemp(join(tmpdir(), "tdas-cli-audience-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "changes.json");
  const original = await create("reports");
  const { site } = await run("sites", "add", DEPLOYMENT, "beta");
  for (const audience of ["replacement", null, false, {}, 1, [2]]) {
    await writeFile(file, JSON.stringify({ displayName: "Changed", audience }));
    for (const operation of ["add", "remove"]) {
      const result = await invoke(
        "definitions",
        "update",
        "reports",
        file,
        "--audience",
        operation,
        "beta",
      );
      assert.notEqual(result.code, 0, `accepted ${JSON.stringify(audience)} with ${operation}`);
      const { definition } = await run("definitions", "show", "reports");
      assert.equal(definition.version, original.version);
      assert.equal(definition.displayName, original.displayName);
      assert.deepEqual(definition.audience, original.audience);
    }
  }
  await writeFile(file, JSON.stringify({ audience: [] }));
  assert.deepEqual(
    (await run("definitions", "update", "reports", file, "--audience", "add", "beta")).definition
      .audience,
    [site.id],
  );
  await writeFile(file, JSON.stringify({ audience: [f.siteId, site.id] }));
  assert.deepEqual(
    (await run("definitions", "update", "reports", file, "--audience", "remove", "beta")).definition
      .audience,
    [f.siteId],
  );
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "add", "beta")).definition
      .audience,
    [f.siteId, site.id],
  );
});
