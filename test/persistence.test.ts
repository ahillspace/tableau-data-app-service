import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
      const result = await (await migrator(db)).migrateTo(history);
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
    const result = await (await migrator(db, schema)).migrateTo("0005-service-admission");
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
    "0007-oauth-renewal-metadata",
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

test("default migrations ignore unrelated history and lock tables with the same names", async (t) => {
  for (const names of [
    ["schema_migrations"],
    ["schema_migrations_lock"],
    ["schema_migrations", "schema_migrations_lock"],
  ]) {
    await t.test(names.join(" and "), async (t) => {
      const url = new URL(await freshDatabaseUrl());
      const tls = { ca: caCert() };
      const setup = openDatabase({ url: url.href, tls, applicationName: "default-setup" }).db;
      try {
        await sql`create schema tdas_default; create schema unrelated`.execute(setup);
        for (const name of names) {
          await sql`create table ${sql.table(`unrelated.${name}`)} (marker text)`.execute(setup);
          await sql`insert into ${sql.table(`unrelated.${name}`)} values ('untouched')`.execute(
            setup,
          );
        }
        await sql`alter database ${sql.id(url.pathname.slice(1))} set search_path to tdas_default`.execute(
          setup,
        );
      } finally {
        await setup.destroy();
      }
      url.searchParams.set("options", "-c timezone=America/Los_Angeles");
      const db = openDatabase({ url: url.href, tls, applicationName: "server-default" }).db;
      t.after(() => db.destroy());
      assert.ok((await migrate(db)).length > 0);
      await assertSchemaCurrent(db);
      assert.equal(await currentRevision(db), 1n);
      assert.deepEqual(await migrate(db), []);
      const where = await sql`
        select current_schema() as schema, current_setting('TimeZone') as timezone,
               to_regclass('tdas_default.schema_migrations') is not null as history,
               to_regclass('tdas_default.schema_migrations_lock') is not null as lock,
               to_regclass('public.installation_revision') is null as outside
      `.execute(db);
      assert.deepEqual(where.rows[0], {
        schema: "tdas_default",
        timezone: "America/Los_Angeles",
        history: true,
        lock: true,
        outside: true,
      });
      for (const name of names) {
        const unrelated = await sql`select marker from ${sql.table(`unrelated.${name}`)}`.execute(
          db,
        );
        assert.deepEqual(unrelated.rows, [{ marker: "untouched" }]);
      }
    });
  }
});

test("default migration retains existing history later in the server search path", async (t) => {
  const url = new URL(await freshDatabaseUrl());
  const tls = { ca: caCert() };
  const setup = openDatabase({
    url: url.href,
    tls,
    schema: "tdas_history",
    applicationName: "history-setup",
  }).db;
  try {
    const previous = await (await migrator(setup, "tdas_history")).migrateTo(
      "0005-service-admission",
    );
    assert.equal(previous.error, undefined);
    await sql`create schema tdas_front`.execute(setup);
    await sql`alter database ${sql.id(url.pathname.slice(1))} set search_path to tdas_front, tdas_history`.execute(
      setup,
    );
  } finally {
    await setup.destroy();
  }
  const db = openDatabase({ url: url.href, tls, applicationName: "later-history" }).db;
  t.after(() => db.destroy());
  assert.deepEqual(await migrate(db), [
    "0006-session-child-indexes",
    "0007-oauth-renewal-metadata",
  ]);
  await assertSchemaCurrent(db);
  assert.deepEqual(await migrate(db), []);
  const where = await sql`
    select current_schema() as schema,
           to_regclass('tdas_front.schema_migrations') is null as no_new_history,
           to_regclass('tdas_front.schema_migrations_lock') is null as no_new_lock,
           to_regclass('tdas_history.app_sessions_sign_in_session') is not null as upgraded
  `.execute(db);
  assert.deepEqual(where.rows[0], {
    schema: "tdas_front",
    no_new_history: true,
    no_new_lock: true,
    upgraded: true,
  });
});

test("table-creating upgrades stay with existing history later in the search path", async (t) => {
  for (const writable of [true, false]) {
    await t.test(writable ? "writable leading schema" : "read-only leading schema", async (t) => {
      const url = new URL(await freshDatabaseUrl());
      const tls = { ca: caCert() };
      const host = openDatabase({ url: url.href, tls, applicationName: "upgrade-host" }).db;
      t.after(() => host.destroy());
      const owner = `owner_${randomUUID().replaceAll("-", "")}`;
      await sql`create role ${sql.id(owner)} login`.execute(host);
      await sql`alter database ${sql.id(url.pathname.slice(1))} owner to ${sql.id(owner)}`.execute(
        host,
      );
      await sql`create schema tdas_front; grant usage on schema tdas_front to ${sql.id(owner)}`.execute(
        host,
      );
      if (writable) await sql`grant create on schema tdas_front to ${sql.id(owner)}`.execute(host);
      url.username = owner;
      url.password = "test-only";
      const original = openDatabase({
        url: url.href,
        tls,
        schema: "tdas_history",
        applicationName: "original-installation",
      }).db;
      t.after(() => original.destroy());
      const previous = await (await migrator(original, "tdas_history")).migrateTo(
        "0004-job-task-settlement",
      );
      assert.equal(previous.error, undefined);
      await original.transaction().execute((tx) => bumpRevision(tx));
      const history =
        await sql`select name, timestamp from schema_migrations order by name`.execute(original);
      await sql`alter database ${sql.id(url.pathname.slice(1))} set search_path to tdas_front, tdas_history`.execute(
        host,
      );
      const upgrading = openDatabase({
        url: url.href,
        tls,
        applicationName: "table-upgrade",
        poolSize: 1,
      }).db;
      t.after(() => upgrading.destroy());
      assert.deepEqual(await migrate(upgrading), [
        "0005-service-admission",
        "0006-session-child-indexes",
        "0007-oauth-renewal-metadata",
      ]);
      assert.deepEqual(await migrate(upgrading), []);
      await assertSchemaCurrent(original);
      assert.equal(await currentRevision(original), 2n);
      const retained =
        await sql`select name, timestamp from schema_migrations where name <= '0004-job-task-settlement' order by name`.execute(
          original,
        );
      assert.deepEqual(retained.rows, history.rows);
      for (const table of [
        "admission_policy",
        "admission_bindings",
        "admission_delegations",
        "admission_decisions",
      ] as const)
        await original.selectFrom(table).selectAll().execute();
      const policy = await original.selectFrom("admission_policy").selectAll().execute();
      assert.deepEqual(policy, [{ id: 1, revision: "trusted-sites" }]);
      const outside =
        await sql`select tablename from pg_tables where schemaname = 'tdas_front'`.execute(host);
      assert.deepEqual(outside.rows, []);
      const path = await sql`show search_path`.execute(upgrading);
      assert.deepEqual(path.rows, [{ search_path: "tdas_front, tdas_history" }]);
    });
  }
});

test("migration reports a missing default schema without creating tables elsewhere", async (t) => {
  const url = new URL(await freshDatabaseUrl());
  url.searchParams.set("options", "-c search_path=missing_schema");
  const db = openDatabase({
    url: url.href,
    tls: { ca: caCert() },
    applicationName: "missing-default",
  }).db;
  t.after(() => db.destroy());
  await assert.rejects(migrate(db), { code: "migration-failed" });
  const result = await sql`
    select to_regclass('public.schema_migrations') is null as no_history,
           to_regclass('public.installation_revision') is null as no_tables
  `.execute(db);
  assert.deepEqual(result.rows[0], { no_history: true, no_tables: true });
});
