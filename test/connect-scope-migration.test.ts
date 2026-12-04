import assert from "node:assert/strict";
import { test } from "node:test";
import { migrate, migrator, openDatabase } from "../src/persistence/database.ts";
import { connectionsHarness } from "./support/connections.ts";
import { caCert, freshDatabaseUrl, testKeys } from "./support/db.ts";
import { oauthAuthentication } from "./support/definitions.ts";
import { appSignIn, identityHarness, tableauSignIn } from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

test("requested-scope migration invalidates started legacy consent and preserves unstarted setup", async () => {
  const tableau = await new TableauStandIn().start();
  const { db } = openDatabase({
    url: await freshDatabaseUrl(),
    tls: { ca: caCert() },
    applicationName: "scope-migration",
  });
  const old = await migrator(db).migrateTo("0002-app-sign-in-loopback");
  assert.equal(old.error, undefined);
  const h = await identityHarness(db, tableau);
  try {
    const c = connectionsHarness(db, { keys: testKeys(), outbound: h.outbound, clock: h.clock });
    const signed = await tableauSignIn(h, tableau, {
      siteId: "site-a",
      siteContentUrl: "alpha",
      userId: "migration-user",
      userName: "migration@example.com",
    });
    const { principal } = await appSignIn(h, signed.cookie);
    await c.definitions.create("test", {
      id: "legacy",
      displayName: "Legacy",
      authentication: oauthAuthentication({
        origin: "https://provider.example",
        clientId: "fixture",
      }),
      ownership: "personal",
      apiHosts: ["https://provider.example"],
      audience: [principal.trustedSiteId],
    });
    const started = await c.connections.startConnect(principal, "legacy", "personal");
    const unstarted = await c.connections.startConnect(principal, "legacy", "personal");
    // An inert row in the real old schema models a consent opened by the pre-snapshot binary.
    await db
      .updateTable("connect_transactions")
      .set({
        started: true,
        state_hash: "legacy-state-fixture",
        pkce_verifier: "legacy-verifier-fixture",
      })
      .where("id", "=", started.transactionId)
      .execute();
    await migrate(db);
    const rows = await db
      .selectFrom("connect_transactions")
      .select(["id", "status", "failure", "requested_scopes", "state_hash", "pkce_verifier"])
      .execute();
    assert.deepEqual(
      rows.find((row) => row.id === started.transactionId),
      {
        id: started.transactionId,
        status: "failed",
        failure: "setup-upgraded",
        requested_scopes: null,
        state_hash: null,
        pkce_verifier: null,
      },
    );
    assert.equal(rows.find((row) => row.id === unstarted.transactionId)?.status, "pending");
  } finally {
    await h.close();
    await db.destroy();
    await tableau.close();
  }
});
