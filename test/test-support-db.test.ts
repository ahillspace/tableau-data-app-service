import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { openDatabase } from "../src/persistence/database.ts";
import { caCert, freshDatabase, freshDatabaseUrl } from "./support/db.ts";

const run = promisify(execFile);

test("failed database creation reports the PostgreSQL error and releases its client", async () => {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  const role = `fixture_${randomBytes(6).toString("hex")}`;
  await admin.connect();
  try {
    await admin.query(`create role ${role} login`);
    const url = new URL(process.env.TDAS_TEST_PG as string);
    url.username = role;
    const { stdout, stderr } = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { freshDatabaseUrl } from './test/support/db.ts';
         try { await freshDatabaseUrl(); process.exitCode = 1; }
         catch (error) { console.log(error.code, error.message); }`,
      ],
      { env: { ...process.env, TDAS_TEST_PG: url.href }, timeout: 4000 },
    );
    assert.match(stdout, /42501 permission denied to create database/);
    assert.equal(stderr, "");
    const connections = await admin.query("select pid from pg_stat_activity where usename=$1", [
      role,
    ]);
    assert.equal(connections.rowCount, 0);
  } finally {
    await admin.query(`drop role ${role}`);
    await admin.end();
  }
});

test("closing owned fixtures removes only their databases and permits shared-pool restarts", async () => {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  await admin.connect();
  const sharedUrl = await freshDatabaseUrl();
  const sharedName = new URL(sharedUrl).pathname.slice(1);
  try {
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
  } finally {
    await admin.query(`drop database ${pg.escapeIdentifier(sharedName)}`);
    await admin.end();
  }
});

test("failed migration disposes its database and preserves the original error", async () => {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  const role = `fixture_${randomBytes(6).toString("hex")}`;
  await admin.connect();
  try {
    await admin.query(`create role ${role} login createdb`);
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
  } finally {
    await admin.query(`drop role ${role}`);
    await admin.end();
  }
});
