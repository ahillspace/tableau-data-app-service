import assert from "node:assert/strict";
import { test } from "node:test";
import { migrate } from "../src/persistence/database.ts";
import { legacyOwner } from "./support/db.ts";

test("requested-scope migration invalidates started legacy consent and preserves unstarted setup", async (t) => {
  const { db, ownerId } = await legacyOwner(t, "0002-app-sign-in-loopback");
  await db
    .insertInto("definitions")
    .values({
      id: "legacy",
      display_name: "Legacy",
      configuration: "{}",
      ownership: "personal",
      enabled: true,
      audience: "[]",
      updated_at: new Date(),
    })
    .execute();
  const pending = {
    definition_id: "legacy",
    generation: 1,
    identity_id: ownerId,
    shared: false,
    expires_at: new Date(Date.now() + 60_000),
  };
  await db
    .insertInto("connect_transactions")
    .values([
      {
        ...pending,
        started: true,
        state_hash: "legacy-state-fixture",
        pkce_verifier: "legacy-verifier-fixture",
      },
      pending,
    ])
    .execute();
  await migrate(db);
  const rows = await db
    .selectFrom("connect_transactions")
    .select(["started", "status", "failure", "requested_scopes", "state_hash", "pkce_verifier"])
    .execute();
  assert.deepEqual(
    rows.find((row) => row.started),
    {
      started: true,
      status: "failed",
      failure: "setup-upgraded",
      requested_scopes: null,
      state_hash: null,
      pkce_verifier: null,
    },
  );
  assert.equal(rows.find((row) => !row.started)?.status, "pending");
});
