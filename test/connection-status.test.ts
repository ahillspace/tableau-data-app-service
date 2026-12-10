import assert from "node:assert/strict";
import { test } from "node:test";
import { type KyselyPlugin, sql } from "kysely";
import { intakeFixture } from "./support/intake.ts";

test("status counts elapsed connection authorization consistently without requiring checkout", async () => {
  const f = await intakeFixture();
  try {
    await f.c.definitions.create("test", {
      id: "short-authorization",
      displayName: "Short authorization",
      ownership: "personal",
      audience: [f.siteId],
      authentication: { method: "static" },
      apiHosts: ["https://provider.example"],
      reauthorizationInterval: 60,
    });
    await f.c.connections.setPersonalCredential(f.app.principal, "short-authorization", {
      kind: "token",
      value: "fixture-key",
    });
    assert.deepEqual((await f.operations.status()).connections.value, {
      connected: 1,
      "needs-authorization": 0,
      disconnected: 0,
    });
    f.h.clock.offsetMs += 61_000;
    assert.deepEqual((await f.operations.status()).connections.value, {
      connected: 0,
      "needs-authorization": 1,
      disconnected: 0,
    });
    const expired = await f.c.connections.listConnections({
      status: "needs-authorization",
      limit: 1,
    });
    assert.equal(expired.length, 1);
    assert.equal(expired[0]?.status, "needs-authorization");
    assert.equal((await f.c.connections.listConnections({ status: "connected" })).length, 0);
    assert.equal(
      (await f.db.selectFrom("connections").select("status").executeTakeFirstOrThrow()).status,
      "connected",
    );
  } finally {
    await f.close();
  }
});

test("status-filter route keeps distinct matches across a concurrent insertion between batches", async () => {
  let insert: (() => Promise<void>) | undefined;
  let inserted = false;
  const plugin: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    async transformResult(args) {
      if (
        !inserted &&
        args.result.rows.length === 1000 &&
        Object.hasOwn(args.result.rows[0]!, "created_cursor")
      ) {
        inserted = true;
        await insert!();
      }
      return args.result;
    },
  };
  const f = await intakeFixture(false, undefined, plugin);
  try {
    for (const id of ["first-expired", "second-expired"]) {
      await f.c.definitions.create("test", {
        id,
        displayName: id,
        ownership: "personal",
        audience: [f.siteId],
        authentication: { method: "static" },
        apiHosts: ["https://provider.example"],
        reauthorizationInterval: 60,
      });
      await f.c.connections.setPersonalCredential(f.app.principal, id, {
        kind: "token",
        value: "fixture-key",
      });
    }
    // Matching rows straddle the 1000-row boundary within one millisecond.
    await sql`update connections set created_at = '2026-01-01T00:00:00.000001Z'::timestamptz
      where definition_id = 'first-expired'`.execute(f.db);
    await sql`update connections set created_at = '2026-01-01T00:00:00.000002Z'::timestamptz
      where definition_id = 'second-expired'`.execute(f.db);
    const history = async (count: number) => {
      await sql`insert into connections (definition_id, generation, owner_identity_id, status,
        sealed, scopes, authorized_at, created_at)
        select definition_id, generation, owner_identity_id, 'disconnected', null, scopes,
          authorized_at, '2026-01-02T00:00:00Z'::timestamptz + n * interval '1 microsecond'
        from connections cross join generate_series(1, ${count}) as n
        where definition_id = 'first-expired' and status = 'connected'`.execute(f.db);
    };
    await history(999);
    insert = () => history(1);
    f.h.clock.offsetMs += 61_000;
    const response = await f.call("/v1/admin/connections?status=needs-authorization&limit=2");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(inserted, true);
    assert.deepEqual(
      body.connections.map((row: { definitionId: string }) => row.definitionId),
      ["second-expired", "first-expired"],
    );
    assert.equal(new Set(body.connections.map((row: { id: string }) => row.id)).size, 2);
  } finally {
    await f.close();
  }
});
