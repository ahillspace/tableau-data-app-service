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

test("CLI manages the default site by its explicit empty content URL", async (t) => {
  const { f, invoke, run, create } = await cliFixture(t);
  const { site } = await run("sites", "add", DEPLOYMENT, "");
  assert.equal(site.contentUrl, "");
  assert.equal((await run("sites", "disable", "")).site.enabled, false);
  assert.equal((await run("sites", "enable", "")).site.enabled, true);
  await create("reports");
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "add", "")).definition.audience,
    [f.siteId, site.id],
  );
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "remove", "")).definition.audience,
    [f.siteId],
  );
  for (const action of ["enable", "disable", "remove"]) {
    assert.equal((await invoke("sites", action)).code, 2);
  }
  for (const verb of ["add", "remove"])
    assert.equal((await invoke("definitions", "update", "reports", "--audience", verb)).code, 2);
  assert.equal(
    (await run("sites", "list")).sites.find((s: { id: string }) => s.id === site.id).enabled,
    true,
  );
  assert.deepEqual(await run("sites", "remove", ""), { removed: true });
  assert.ok(!(await run("sites", "list")).sites.some((s: { id: string }) => s.id === site.id));
  const named = await run("sites", "add", DEPLOYMENT, "beta");
  assert.equal((await run("sites", "disable", "beta")).site.id, named.site.id);
  assert.equal((await run("sites", "enable", named.site.id)).site.enabled, true);
  assert.deepEqual(await run("sites", "remove", named.site.id), { removed: true });
});

test("CLI requires a site ID when the default-site content URL is ambiguous", async (t) => {
  const { f, invoke, run, create } = await cliFixture(t);
  await run("sites", "add", DEPLOYMENT, "");
  await f.db
    .insertInto("deployments")
    .values({ id: "cloud-other", kind: "tableau-cloud", pod_origin: "https://other.test" })
    .execute();
  const { site } = await run("sites", "add", "cloud-other", "");
  await create("reports");
  for (const args of [
    ["sites", "disable", ""],
    ["sites", "enable", ""],
    ["sites", "remove", ""],
    ["definitions", "update", "reports", "--audience", "add", ""],
    ["definitions", "update", "reports", "--audience", "remove", ""],
  ]) {
    const result = await invoke(...args);
    assert.equal(result.code, 2);
    assert.match(result.error, /several deployments; use the site ID/);
  }
  assert.equal((await run("sites", "disable", site.id)).site.enabled, false);
});

test("CLI matches a unique site content URL without case sensitivity", async (t) => {
  const { f, run, create } = await cliFixture(t);
  const { site } = await run("sites", "add", DEPLOYMENT, "Finance");
  assert.equal((await run("sites", "disable", "finance")).site.id, site.id);
  assert.equal((await run("sites", "enable", "FINANCE")).site.enabled, true);
  await create("reports");
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "add", "fInAnCe")).definition
      .audience,
    [f.siteId, site.id],
  );
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "remove", "FINANCE")).definition
      .audience,
    [f.siteId],
  );
  assert.deepEqual(await run("sites", "remove", "finance"), { removed: true });
});

test("CLI rejects case-insensitive site ambiguity before site or audience changes", async (t) => {
  const { f, invoke, run, create } = await cliFixture(t);
  const { site: first } = await run("sites", "add", DEPLOYMENT, "Finance");
  await f.db
    .insertInto("deployments")
    .values({ id: "cloud-other", kind: "tableau-cloud", pod_origin: "https://other.test" })
    .execute();
  const { site: second } = await run("sites", "add", "cloud-other", "finance");
  await create("reports");
  await run("definitions", "update", "reports", "--audience", "add", first.id);
  await run("definitions", "update", "reports", "--audience", "add", second.id);
  const sites = await run("sites", "list");
  const definition = await run("definitions", "show", "reports");
  for (const name of ["finance", "Finance", "FINANCE", "fInAnCe"])
    for (const args of [
      ["sites", "disable", name],
      ["sites", "enable", name],
      ["sites", "remove", name],
      ["definitions", "update", "reports", "--audience", "add", name],
      ["definitions", "update", "reports", "--audience", "remove", name],
    ]) {
      const result = await invoke(...args);
      assert.equal(result.code, 2, `${args.join(" ")} selected an ambiguous site`);
      assert.match(result.error, /several deployments; use the site ID/);
      assert.deepEqual(await run("sites", "list"), sites);
      assert.deepEqual(await run("definitions", "show", "reports"), definition);
    }
  assert.equal((await run("sites", "disable", first.id)).site.id, first.id);
  assert.equal((await run("sites", "enable", first.id)).site.enabled, true);
  assert.deepEqual(
    (await run("definitions", "update", "reports", "--audience", "remove", first.id)).definition
      .audience,
    [f.siteId, second.id],
  );
  assert.deepEqual(await run("sites", "remove", first.id), { removed: true });
  assert.ok(
    (await run("sites", "list")).sites.some((site: { id: string }) => site.id === second.id),
  );
});

test("CLI audit filters definitions before applying pagination", async (t) => {
  const { f, invoke, run, create } = await cliFixture(t);
  await create("reports");
  await run("definitions", "update", "reports", "--disable");
  await create("supplies");
  assert.equal((await run("audit", "--limit", "1")).entries[0].subject, "supplies");
  const response = await f.call("/v1/admin/audit?definition=reports&limit=1");
  assert.equal(response.status, 200);
  const expected = await response.json();
  assert.equal(expected.entries[0].subject, "reports");
  const first = await run("audit", "--definition", "reports", "--limit", "1");
  assert.deepEqual(first, expected);
  const second = await run(
    "audit",
    "--definition",
    "reports",
    "--limit",
    "1",
    "--before",
    first.entries[0].id,
  );
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].subject, "reports");
  assert.ok(BigInt(second.entries[0].id) < BigInt(first.entries[0].id));
  assert.deepEqual(
    await run("audit", "--definition", "reports", "--before", second.entries[0].id),
    { entries: [] },
  );
  assert.deepEqual(await run("audit", "--definition", "missing"), { entries: [] });
  assert.equal((await invoke("audit", "--definition", "Reports")).code, 1);
  assert.equal((await invoke("audit", "--definition")).code, 2);
});
