import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "kysely";
import { migrate } from "../src/persistence/database.ts";
import { Log } from "../src/platform/log.ts";
import { Maintenance } from "../src/worker/maintenance.ts";
import { legacyOwner } from "./support/db.ts";

test("session maintenance upgrades retained child lookups without scanning unrelated sessions", async (t) => {
  const { db, ownerId } = await legacyOwner(t, "0005-service-admission");
  const now = new Date();
  const retained = await db
    .insertInto("sign_in_sessions")
    .values({
      identity_id: ownerId,
      cookie_hash: "retained",
      verified_at: now,
      expires_at: new Date(now.getTime() + 86400_000),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const expired = await sql<{ id: string }>`
    insert into sign_in_sessions (identity_id, cookie_hash, verified_at, expires_at)
    select ${ownerId}, 'expired-' || n, ${now}, ${now}::timestamptz - interval '1 minute'
    from generate_series(1, 500) as n returning id
  `.execute(db);
  const expiredId = expired.rows[0]?.id;
  assert.ok(expiredId);
  for (const [parentId, count, prefix] of [
    [retained.id, 10000, "retained"],
    [expiredId, 1, "cascade"],
  ] as const) {
    await sql`
      insert into app_sessions
        (identity_id, sign_in_session_id, bearer_hash, kind, attribution, location, expires_at)
      select ${ownerId}, ${parentId}, ${prefix} || n, 'app', '{}', '{}',
        ${now}::timestamptz + interval '1 day'
      from generate_series(1, ${count}) as n
    `.execute(db);
    await sql`
      insert into restore_tokens (sign_in_session_id, token_hash, expires_at)
      select ${parentId}, ${prefix} || n, ${now}::timestamptz + interval '1 day'
      from generate_series(1, ${count === 1 ? 1 : 2000}) as n
    `.execute(db);
  }
  await migrate(db);
  await sql`analyze app_sessions`.execute(db);
  await sql`analyze restore_tokens`.execute(db);
  const maintenance = new Maintenance({
    db,
    clock: { now: () => now },
    jobs: { cleanup: async () => ({ results: 0, records: 0 }) },
    log: new Log(() => {}),
  });
  const start = performance.now();
  const removed = await maintenance.run();
  t.diagnostic(
    `500 expired parents with 10000 retained app sessions and 2000 restore tokens: ${performance.now() - start} ms`,
  );
  assert.equal(removed.sign_in_sessions, 500);
  assert.equal(removed.app_sessions, 0);
  assert.equal(removed.restore_tokens, 0);
  for (const [table, expected] of [
    ["app_sessions", 10000],
    ["restore_tokens", 2000],
  ] as const) {
    const count = await db
      .selectFrom(table)
      .select(sql<number>`count(*)::int`.as("n"))
      .executeTakeFirstOrThrow();
    assert.equal(
      count.n,
      expected,
      "unexpired parents retain their children and expired parents cascade",
    );
    const plan = await sql<{ "QUERY PLAN": unknown }>`
      explain (format json) select id from ${sql.table(table)} where sign_in_session_id = ${expiredId}
    `.execute(db);
    assert.match(JSON.stringify(plan.rows), /Index (?:Only )?Scan|Bitmap Index Scan/, table);
    assert.doesNotMatch(JSON.stringify(plan.rows), /Seq Scan/, table);
  }
});
