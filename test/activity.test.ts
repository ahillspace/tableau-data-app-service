import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Operations } from "../src/operations/status.ts";
import { Log } from "../src/platform/log.ts";
import { freshDatabase } from "./support/db.ts";
import { appSignIn, identityHarness, operatorSignIn, tableauSignIn } from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

test("activity excludes app and operator sessions beyond a shortened sign-in limit", async (t) => {
  const { db, close } = await freshDatabase();
  t.after(close);
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const original = await identityHarness(db, tableau);
  t.after(() => original.close());
  const sessions = [];
  for (const appId of ["old-app", "cutoff-app", "current-app"]) {
    const signIn = await tableauSignIn(original, tableau, {
      siteId: "site-a",
      siteContentUrl: "alpha",
      userId: "user-op",
      userName: "op@example.com",
    });
    sessions.push({
      signIn,
      app: await appSignIn(original, signIn.cookie, appId),
      operator: await operatorSignIn(original, signIn.cookie),
    });
  }
  const day = 86400_000;
  const now = new Date();
  const clock = { now: () => now };
  const shortened = await identityHarness(db, tableau, { signInLimitSeconds: 3 * 86400 });
  t.after(() => shortened.close());
  shortened.clock.now = clock.now;
  for (const [index, age] of [4 * day, 3 * day, 3 * day - 1].entries()) {
    await db
      .updateTable("sign_in_sessions")
      .set({ verified_at: new Date(now.getTime() - age) })
      .where("id", "=", sessions[index]!.signIn.session.id)
      .execute();
  }
  const observations = new Operations({
    db,
    instanceId: randomUUID(),
    role: "api",
    startedAt: now,
    clock,
    signInLimitSeconds: 3 * 86400,
    log: new Log(() => {}),
    eventsEnabled: false,
    eventsReady: () => false,
    version: "test",
  });
  for (const [index, session] of sessions.entries()) {
    for (const bearer of [session.app.bearer, session.operator.bearer]) {
      const principal = await shortened.identity.authenticate(bearer);
      assert.equal(Boolean(principal), index === 2);
    }
    assert.equal(
      Boolean(await shortened.identity.readSignInSession(session.signIn.cookie)),
      index === 2,
    );
  }
  assert.deepEqual((await observations.status()).activity.value, {
    windowSeconds: 900,
    activeSessions: 2,
    activeApps: 1,
  });
  await db
    .deleteFrom("app_sessions")
    .where("id", "=", sessions[2]!.app.principal.sessionId)
    .execute();
  assert.deepEqual((await observations.status()).activity.value, {
    windowSeconds: 900,
    activeSessions: 1,
    activeApps: 0,
  });
});
