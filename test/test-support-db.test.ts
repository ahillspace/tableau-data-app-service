import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { caCert } from "./support/db.ts";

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
