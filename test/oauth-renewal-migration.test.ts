import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "kysely";
import { assertSchemaCurrent, migrate } from "../src/persistence/database.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { legacyOwner, testKeys } from "./support/db.ts";

test("OAuth renewal migration backfills bounded batches atomically and retries without reauthorization", async (t) => {
  const { db } = await legacyOwner(t, "0006-session-child-indexes");
  const sealer = new Sealer(testKeys());
  await db
    .insertInto("definitions")
    .values(
      Array.from({ length: 210 }, (_, i) => ({
        id: `oauth-${i}`,
        display_name: `OAuth ${i}`,
        configuration: JSON.stringify({
          authentication: { method: i === 205 ? "client_credentials" : "authorization_code" },
        }),
        ownership: "shared" as const,
        enabled: true,
        audience: "[]",
        updated_at: new Date(),
      })),
    )
    .execute();
  const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const authorized = new Date("2026-01-01T00:00:00Z");
  const expiry = new Date("2026-01-01T01:00:00Z");
  const sealed = (i: number, plain: string) =>
    JSON.stringify(sealer.seal("credential", id(i), plain));
  // The final relevant row fails only after two batches have already been classified.
  const rows = Array.from({ length: 205 }, (_, i) => ({
    id: id(i),
    definition_id: `oauth-${i}`,
    generation: 1,
    owner_identity_id: null,
    status: "connected" as const,
    sealed: sealed(
      i,
      JSON.stringify({ accessToken: "synthetic", ...(i % 2 ? { refreshToken: "renewal" } : {}) }),
    ),
    account: null,
    account_name: null,
    scopes: "[]",
    authorized_at: authorized,
    credential_expires_at: expiry,
    updated_at: authorized,
  }));
  rows.at(-1)!.sealed = sealed(204, "unreadable-json");
  await db.insertInto("connections").values(rows).execute();
  // These rows need no expiry classification and their sealed data must never be opened.
  await db
    .insertInto("connections")
    .values([
      { ...rows[0]!, id: id(205), definition_id: "oauth-205", sealed: "{}" },
      {
        ...rows[0]!,
        id: id(206),
        definition_id: "oauth-206",
        credential_expires_at: null,
        sealed: "{}",
      },
      {
        ...rows[0]!,
        id: id(207),
        definition_id: "oauth-207",
        status: "disconnected",
        sealed: null,
      },
      { ...rows[0]!, id: id(208), definition_id: "oauth-208", generation: 0, sealed: "{}" },
      {
        ...rows[0]!,
        id: id(209),
        definition_id: "oauth-209",
        status: "needs-authorization",
        sealed: "{}",
      },
    ])
    .execute();
  const before = await db
    .selectFrom("connections")
    .select(["id", "status", "sealed", "authorized_at", "updated_at"])
    .orderBy("id")
    .execute();
  const history = await sql`select name, timestamp from schema_migrations order by name`.execute(
    db,
  );
  for (const opening of [undefined, new Sealer(testKeys()), sealer]) {
    await assert.rejects(migrate(db, { sealer: opening }), { code: "migration-failed" });
    const columns =
      await sql`select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'connections' and column_name = 'oauth_nonrenewable'`.execute(
        db,
      );
    assert.deepEqual(columns.rows, [], "failed data migration rolls back the schema change");
    assert.deepEqual(
      (await sql`select name, timestamp from schema_migrations order by name`.execute(db)).rows,
      history.rows,
    );
    assert.deepEqual(
      await db
        .selectFrom("connections")
        .select(["id", "status", "sealed", "authorized_at", "updated_at"])
        .orderBy("id")
        .execute(),
      before,
    );
  }
  await db
    .updateTable("connections")
    .set({ sealed: sealed(204, '{"accessToken":"synthetic"}') })
    .where("id", "=", id(204))
    .execute();
  assert.deepEqual(await migrate(db, { sealer }), ["0007-oauth-renewal-metadata"]);
  await assertSchemaCurrent(db);
  assert.deepEqual(await migrate(db), []);
  const classified = await db
    .selectFrom("connections")
    .select(["id", "oauth_nonrenewable", "status", "authorized_at", "updated_at"])
    .orderBy("id")
    .execute();
  for (const [i, row] of classified.entries()) {
    assert.equal(row.oauth_nonrenewable, i < 205 && i % 2 === 0);
    assert.equal(row.status, before[i]!.status);
    assert.equal(row.authorized_at.getTime(), authorized.getTime());
    assert.equal(row.updated_at.getTime(), authorized.getTime());
  }
});
