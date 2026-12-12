import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { openDatabase } from "../src/persistence/database.ts";
import { caCert, freshDatabase, freshDatabaseUrl } from "./support/db.ts";

const run = promisify(execFile);

async function withAdmin(
  action: (admin: pg.Client, cleanup: (sql: string) => void) => Promise<void>,
) {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  const cleanup: string[] = [];
  const errors: unknown[] = [];
  try {
    await admin.connect();
    await action(admin, (sql) => cleanup.push(sql));
  } catch (error) {
    errors.push(error);
  }
  for (const sql of cleanup.reverse()) {
    try {
      await admin.query(sql);
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await admin.end();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, "Database fixture test and cleanup failed", {
      cause: errors[0],
    });
}

test("failed database creation reports the PostgreSQL error and releases its client", async () => {
  const role = `fixture_${randomBytes(6).toString("hex")}`;
  await withAdmin(async (admin, cleanup) => {
    await admin.query(`create role ${role} login`);
    cleanup(`drop role ${role}`);
    const url = new URL(process.env.TDAS_TEST_PG as string);
    url.username = role;
    const { stdout, stderr } = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { freshDatabaseUrl } from './test/support/db.ts';
         try { await freshDatabaseUrl(); process.exitCode = 1; }
         catch (error) { console.log(error.code); }`,
      ],
      { env: { ...process.env, TDAS_TEST_PG: url.href }, timeout: 4000 },
    );
    assert.equal(stdout.trim(), "42501");
    assert.equal(stderr, "");
    const connections = await admin.query("select pid from pg_stat_activity where usename=$1", [
      role,
    ]);
    assert.equal(connections.rowCount, 0);
  });
});

test("closing owned fixtures removes only their databases and permits shared-pool restarts", async () => {
  await withAdmin(async (admin, cleanup) => {
    const sharedUrl = await freshDatabaseUrl();
    const sharedName = new URL(sharedUrl).pathname.slice(1);
    cleanup(`drop database ${pg.escapeIdentifier(sharedName)}`);
    for (let i = 0; i < 3; i++) {
      const fixture = await freshDatabase();
      const name = new URL(fixture.url).pathname.slice(1);
      try {
        // A fixture's URL remains valid when a replica closes or restarts its own pool.
        for (let restart = 0; restart < 2; restart++) {
          const replica = openDatabase({
            url: fixture.url,
            tls: { ca: caCert() },
            applicationName: "fixture-replica",
          });
          try {
            await replica.db.selectFrom("installation_revision").selectAll().execute();
          } finally {
            await replica.db.destroy();
          }
        }
      } finally {
        await fixture.close();
      }
      const retained = await admin.query("select datname from pg_database where datname=$1", [
        name,
      ]);
      assert.equal(retained.rowCount, 0, "a closed fixture must release its physical database");
      await fixture.close();
    }
    // URL-only fixtures have no pool owner and must survive separate role/pool lifetimes.
    for (let restart = 0; restart < 2; restart++) {
      const client = new pg.Client({ connectionString: sharedUrl, ssl: { ca: caCert() } });
      await client.connect();
      try {
        assert.equal(
          (await client.query("select current_database() as name")).rows[0].name,
          sharedName,
        );
      } finally {
        await client.end();
      }
    }
  });
});

test("failed migration disposes its database and preserves the original error", async () => {
  const role = `fixture_${randomBytes(6).toString("hex")}`;
  await withAdmin(async (admin, cleanup) => {
    await admin.query(`create role ${role} login createdb`);
    cleanup(`drop role ${role}`);
    await admin.query(`alter role ${role} set search_path=pg_catalog`);
    const url = new URL(process.env.TDAS_TEST_PG as string);
    url.username = role;
    const { stdout, stderr } = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { freshDatabase } from './test/support/db.ts';
         try { await freshDatabase(); process.exitCode = 1; }
         catch (error) { console.log(error.code, error.cause?.code); }`,
      ],
      { env: { ...process.env, TDAS_TEST_PG: url.href }, timeout: 4000 },
    );
    assert.equal(stdout.trim(), "migration-failed 42501");
    assert.equal(stderr, "");
    const databases = await admin.query(
      "select datname from pg_database where datdba=(select oid from pg_roles where rolname=$1)",
      [role],
    );
    assert.equal(databases.rowCount, 0);
  });
});

test("an assertion and blocked role teardown both survive while the test admin closes", async () => {
  await withAdmin(async (observer, cleanup) => {
    const role = `fixture_${randomBytes(6).toString("hex")}`;
    await observer.query(`create role ${role}`);
    cleanup(`drop role ${role}`);
    const url = await freshDatabaseUrl();
    const name = pg.escapeIdentifier(new URL(url).pathname.slice(1));
    cleanup(`drop database ${name}`);
    await observer.query(`alter database ${name} owner to ${role}`);
    const original = new Error("fixture assertion failed");
    await assert.rejects(
      withAdmin(async (admin, onCleanup) => {
        await admin.query("select set_config('application_name', $1, false)", [role]);
        onCleanup(`drop role ${role}`);
        throw original;
      }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.cause, original);
        assert.equal(error.errors[0], original);
        assert.equal(error.errors[1].code, "2BP01");
        return true;
      },
    );
    const connections = await observer.query(
      "select pid from pg_stat_activity where application_name=$1",
      [role],
    );
    assert.equal(connections.rowCount, 0);
  });
});
