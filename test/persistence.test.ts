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
