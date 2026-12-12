import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sql } from "kysely";
import {
  assertSchemaCurrent,
  migrate,
  migrator,
  openDatabase,
} from "../src/persistence/database.ts";
import { bumpRevision, currentRevision } from "../src/persistence/revision.ts";
import { caCert, freshDatabase, freshDatabaseUrl } from "./support/db.ts";
import { makeCertificates } from "./support/postgres.ts";

test("V2: connections verify the server certificate against the configured CA", async () => {
  const url = await freshDatabaseUrl();
  const good = openDatabase({ url, tls: { ca: caCert() }, applicationName: "t" });
  await migrate(good.db);
  await good.db.destroy();

  const other = mkdtempSync(join(tmpdir(), "tdas-ca-"));
  makeCertificates(other, "localhost", "DNS:localhost");
  const wrong = openDatabase({
    url,
    tls: { ca: readFileSync(join(other, "ca.crt"), "utf8") },
    applicationName: "t",
  });
  await assert.rejects(assertSchemaCurrent(wrong.db), (error: Error) =>
    /certificate|schema/.test(`${error.message} ${String(error.cause)}`),
  );
  await wrong.db.destroy();

  // Without the CA, the throwaway certificate is not publicly trusted, so the connection fails too.
  const none = openDatabase({ url: `${url}?sslmode=disable`, applicationName: "t" });
  await assert.rejects(
    none.db.selectFrom("installation_revision").selectAll().execute(),
    /certificate/,
  );
  await none.db.destroy();
});

test("API and worker refuse a schema that is behind", async () => {
  const url = await freshDatabaseUrl();
  const { db } = openDatabase({ url, tls: { ca: caCert() }, applicationName: "t" });
  await assert.rejects(assertSchemaCurrent(db), { code: "schema-behind" });
  await migrate(db);
  await assertSchemaCurrent(db);
  await db.destroy();
});

test("the installation revision only moves when bumped in a transaction", async () => {
  const { db, close } = await freshDatabase();
  try {
    const before = await currentRevision(db);
    await db.transaction().execute((tx) => bumpRevision(tx));
    assert.equal(await currentRevision(db), before + 1n);
    await assert.rejects(
      db.transaction().execute(async (tx) => {
        await bumpRevision(tx);
        throw new Error("rollback");
      }),
    );
    assert.equal(await currentRevision(db), before + 1n);
  } finally {
    await close();
  }
});

test("readiness requires the exact supported migration history", async () => {
  const url = await freshDatabaseUrl();
  const { db } = openDatabase({ url, tls: { ca: caCert() }, applicationName: "migration-history" });
  try {
    for (const history of ["0001-initial", "0002-app-sign-in-loopback"]) {
      const result = await migrator(db).migrateTo(history);
      assert.equal(result.error, undefined);
      await assert.rejects(assertSchemaCurrent(db), { code: "schema-behind" });
    }
    await migrate(db);
    await assertSchemaCurrent(db);
    await sql`insert into schema_migrations (name, timestamp) values ('9999-future-release', '2099-01-01T00:00:00.000Z')`.execute(
      db,
    );
    await assert.rejects(assertSchemaCurrent(db), { code: "schema-ahead" });
    await sql`alter table schema_migrations rename column timestamp to unreadable_timestamp`.execute(
      db,
    );
    await assert.rejects(assertSchemaCurrent(db), { code: "schema-unknown" });
    await sql`alter table schema_migrations rename column unreadable_timestamp to timestamp`.execute(
      db,
    );
    await sql`alter table schema_migrations rename column name to unreadable`.execute(db);
    await assert.rejects(assertSchemaCurrent(db), { code: "schema-unknown" });
  } finally {
    await db.destroy();
  }
});

test("DATABASE_SCHEMA keeps the service's tables in their own schema, created by migrate", async () => {
  const url = await freshDatabaseUrl();
  const tls = { ca: caCert() };
  const west = openDatabase({ url, tls, schema: "tdas_west", applicationName: "t" }).db;
  const east = openDatabase({ url, tls, schema: "tdas_east", applicationName: "t" }).db;
  const plain = openDatabase({ url, tls, applicationName: "t" }).db;
  try {
    // Before migrate the schema does not exist, and readiness reports the schema as behind.
    await assert.rejects(assertSchemaCurrent(west), { code: "schema-behind" });
    assert.ok((await migrate(west, { schema: "tdas_west" })).length > 0);
    await assertSchemaCurrent(west);
    // Another installation in the same database, and the default schema, are untouched.
    await assert.rejects(assertSchemaCurrent(east), { code: "schema-behind" });
    await assert.rejects(assertSchemaCurrent(plain), { code: "schema-behind" });
    const where = await sql<{ schema: string | null; outside: string | null }>`
      select to_regclass('tdas_west.schema_migrations')::text as schema,
             to_regclass('public.schema_migrations')::text as outside`.execute(plain);
    assert.deepEqual(where.rows[0], {
      schema: "tdas_west.schema_migrations",
      outside: null,
    });
    // Rerunning migrate on an existing schema applies nothing.
    assert.deepEqual(await migrate(west, { schema: "tdas_west" }), []);
    await migrate(east, { schema: "tdas_east" });
    await assertSchemaCurrent(east);
  } finally {
    await Promise.all([west.destroy(), east.destroy(), plain.destroy()]);
  }
});

test("DATABASE_SCHEMA preserves URL options while keeping fresh tables and history together", async (t) => {
  const url = new URL(await freshDatabaseUrl());
  url.searchParams.set("options", "-c timezone=UTC -c work_mem=4MB");
  url.searchParams.append(
    "options",
    "-c timezone=America/New_York -c work_mem=8MB -c search_path=public",
  );
  const { db, pool } = openDatabase({
    url: url.href,
    tls: { ca: caCert() },
    schema: "tdas_options",
    applicationName: "schema-options",
  });
  t.after(() => db.destroy());
  const defaults = openDatabase({
    url: url.href,
    tls: { ca: caCert() },
    applicationName: "default-options",
  });
  t.after(() => defaults.db.destroy());
  const defaultOptions = await sql`
    select current_schema() as schema, current_setting('TimeZone') as timezone,
           current_setting('work_mem') as work_mem
  `.execute(defaults.db);
  assert.deepEqual(defaultOptions.rows[0], {
    schema: "public",
    timezone: "America/New_York",
    work_mem: "8MB",
  });
  await migrate(db, { schema: "tdas_options" });
  await assertSchemaCurrent(db);
  const clients = await Promise.all([pool.connect(), pool.connect()]);
  try {
    for (const client of clients) {
      const result = await client.query(`
        select current_schema() as schema, current_setting('TimeZone') as timezone,
               current_setting('work_mem') as work_mem,
               to_regclass('public.installation_revision')::text as outside
      `);
      assert.deepEqual(result.rows[0], {
        schema: "tdas_options",
        timezone: "America/New_York",
        work_mem: "8MB",
        outside: null,
      });
    }
  } finally {
    for (const client of clients) client.release();
  }
  assert.equal(await currentRevision(db), 1n);
  assert.deepEqual(await migrate(db, { schema: "tdas_options" }), []);
});

test("DATABASE_SCHEMA upgrades only its installation when the URL contains timezone options", async (t) => {
  const url = new URL(await freshDatabaseUrl());
  const tls = { ca: caCert() };
  const plain = openDatabase({ url: url.href, tls, applicationName: "adjacent-installation" }).db;
  const named = openDatabase({
    url: url.href,
    tls,
    schema: "tdas_named",
    applicationName: "named-installation",
  }).db;
  t.after(() => Promise.all([plain.destroy(), named.destroy()]));
  for (const [db, schema] of [
    [plain, undefined],
    [named, "tdas_named"],
  ] as const) {
    const result = await migrator(db, schema).migrateTo("0005-service-admission");
    assert.equal(result.error, undefined);
  }
  url.searchParams.set("options", "-c timezone=UTC");
  const upgrading = openDatabase({
    url: url.href,
    tls,
    schema: "tdas_named",
    applicationName: "upgrade-options",
  }).db;
  t.after(() => upgrading.destroy());
  assert.deepEqual(await migrate(upgrading, { schema: "tdas_named" }), [
    "0006-session-child-indexes",
  ]);
  await assertSchemaCurrent(upgrading);
  const indexes = await sql<{ schemaname: string; indexname: string }>`
    select schemaname, indexname from pg_indexes
    where indexname in ('app_sessions_sign_in_session', 'restore_tokens_sign_in_session')
    order by indexname
  `.execute(plain);
  assert.deepEqual(indexes.rows, [
    { schemaname: "tdas_named", indexname: "app_sessions_sign_in_session" },
    { schemaname: "tdas_named", indexname: "restore_tokens_sign_in_session" },
  ]);
  await assert.rejects(assertSchemaCurrent(plain), { code: "schema-behind" });
});
