import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { sql } from "kysely";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import type { ConnectionRecord } from "../src/connections/service.ts";
import { intakeFixture } from "./support/intake.ts";

async function packagedCli(t: TestContext): Promise<typeof tdas> {
  const root = await mkdtemp(join(tmpdir(), "tdas-operator-connections-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const metadata = JSON.parse(await readFile("dist/release/cli.json", "utf8"));
  execFileSync("tar", ["-xzf", join("dist/release", metadata.filename), "-C", root]);
  return (await import(pathToFileURL(join(root, "package/tdas.js")).href)).tdas;
}

test("operators page to older matching personal connections through the API and CLI package", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  await f.c.definitions.create("test", {
    id: "personal",
    displayName: "Personal",
    ownership: "personal",
    audience: [f.siteId],
    authentication: { method: "static" },
    apiHosts: ["https://provider.example"],
  });
  await f.c.connections.setPersonalCredential(f.app.principal, "personal", {
    kind: "token",
    value: "synthetic-key",
  });
  const oldest = await f.db.selectFrom("connections").select("id").executeTakeFirstOrThrow();
  await sql`update connections set created_at = '2026-01-01T00:00:00.000001Z'::timestamptz`.execute(
    f.db,
  );
  await sql`insert into identities (deployment_id, site_id, user_id, site_content_url, user_name, last_verified_at)
    select deployment_id, site_id, 'synthetic-' || n, site_content_url, 'Viewer ' || n, last_verified_at
    from identities cross join generate_series(1, 1000) as n where id = ${f.app.principal.identityId}::uuid`.execute(
    f.db,
  );
  await sql`insert into connections (definition_id, generation, owner_identity_id, status, sealed, scopes, authorized_at, created_at)
    select c.definition_id, c.generation, i.id, c.status, c.sealed, c.scopes, c.authorized_at,
      '2026-01-01T00:00:00.000002Z'::timestamptz
    from connections c cross join identities i where c.id = ${oldest.id}::uuid and i.user_id like 'synthetic-%'`.execute(
    f.db,
  );
  const response = await f.call(
    "/v1/admin/connections?definition=personal&status=connected&limit=1000",
  );
  assert.equal(response.status, 200);
  const first: ConnectionRecord[] = (await response.json()).connections;
  assert.equal(first.length, 1000);
  assert.ok(!first.some((row) => row.id === oldest.id));
  const tied = await f.call(
    `/v1/admin/connections?definition=personal&limit=1000&before=${first[0]!.id}`,
  );
  assert.deepEqual(
    (await tied.json()).connections.map((row: ConnectionRecord) => row.id),
    [...first.slice(1).map((row) => row.id), oldest.id],
  );
  const boundary = first.at(-1)!.id;
  const path = `/v1/admin/connections?definition=personal&status=connected&limit=1000&before=${boundary}`;
  const second = await f.call(path);
  assert.equal(second.status, 200);
  assert.deepEqual(
    (await second.json()).connections.map((row: ConnectionRecord) => row.id),
    [oldest.id],
  );
  const empty = await f.call(`/v1/admin/connections?before=${oldest.id}`);
  assert.deepEqual((await empty.json()).connections, []);
  for (const before of ["invalid", randomUUID()]) {
    assert.equal((await f.call(`/v1/admin/connections?before=${before}`)).status, 400);
  }
  const output: string[] = [],
    errors: string[] = [];
  const deps: CliDeps = {
    fetch,
    store: {
      get: async (key) =>
        key === "current-service" ? f.origin : key === f.origin ? f.grant.bearer : undefined,
      set: async () => assert.fail("unexpected credential write"),
      delete: async () => assert.fail("unexpected credential deletion"),
    },
    env: {},
    open: async () => assert.fail("unexpected browser"),
    out: (text) => output.push(text),
    err: (text) => errors.push(text),
  };
  for (const run of [tdas, await packagedCli(t)]) {
    output.length = 0;
    assert.equal(
      await run(
        [
          "connections",
          "list",
          "--definition",
          "personal",
          "--status",
          "connected",
          "--limit",
          "1000",
          "--before",
          boundary,
        ],
        deps,
      ),
      0,
      errors.join("\n"),
    );
    assert.deepEqual(
      JSON.parse(output.join("\n")).connections.map((row: ConnectionRecord) => row.id),
      [oldest.id],
    );
  }
});
