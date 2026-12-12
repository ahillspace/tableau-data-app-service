import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { sql } from "kysely";
import {
  addOperator,
  addSite,
  applyBootstrap,
  isOperator,
  listOperators,
  listSites,
  removeOperator,
  removeSite,
  setSiteEnabled,
} from "../src/identity/directory.ts";
import { sameIdentity } from "../src/identity/types.ts";
import type { Db } from "../src/persistence/database.ts";
import { parseBootstrap } from "../src/platform/bootstrap.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { pkceChallenge, randomToken } from "../src/platform/secrets.ts";
import { readAttribution } from "../src/sdk/index.ts";
import { Maintenance } from "../src/worker/maintenance.ts";
import { freshDatabase } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  type IdentityHarness,
  identityHarness,
  operatorSignIn,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn, type TableauUser } from "./support/tableau.ts";

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ServiceError, String(error));
    return error.code;
  }
  assert.fail("expected a ServiceError");
}

const alice: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-a",
  userName: "alice@example.com",
  email: "alice@example.com",
};
const operator: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-op",
  userName: "op@example.com",
};

describe("identity", () => {
  let tableau: TableauStandIn;
  let db: Db;
  let closeDb: () => Promise<void>;
  let h: IdentityHarness;

  before(async () => {
    tableau = await new TableauStandIn().start();
  });
  after(() => tableau.close());
  beforeEach(async () => {
    tableau.faults = {};
    if (closeDb) {
      await h.close();
      await closeDb();
    }
    ({ db, close: closeDb } = await freshDatabase());
    h = await identityHarness(db, tableau);
  });
  after(async () => {
    await h.close();
    await closeDb();
  });

  test("V3 a valid Tableau sign-in yields an identity from sessions/current and keeps no Tableau token", async () => {
    const result = await tableauSignIn(h, tableau, alice, "/sign-in/abc");
    assert.equal(result.returnTo, "/sign-in/abc");
    assert.deepEqual(result.session.identity, {
      deploymentId: DEPLOYMENT,
      siteId: "site-a",
      userId: "user-a",
    });
    const row = await db.selectFrom("identities").selectAll().executeTakeFirstOrThrow();
    assert.equal(row.user_name, "alice@example.com");
    assert.equal(
      await db.selectFrom("sign_in_transactions").select("id").executeTakeFirst(),
      undefined,
    );
    const dump = JSON.stringify(await db.selectFrom("sign_in_sessions").selectAll().execute());
    assert.ok(!dump.includes("Bearer"));
  });

  test("V3 state, PKCE, nonce, signature, audience, at_hash when present, userinfo and session are each enforced", async () => {
    const begun = await h.identity.beginTableauSignIn({ deploymentId: DEPLOYMENT, returnTo: "/x" });
    const query = tableau.authorize(begun.authorizationUrl, alice);
    const wrongState = new URLSearchParams(query);
    wrongState.set("state", "forged");
    assert.equal(
      await code(
        h.identity.completeTableauSignIn({ query: wrongState, browserToken: begun.browserToken }),
      ),
      "sign-in-transaction-invalid",
    );
    assert.equal(
      await code(h.identity.completeTableauSignIn({ query, browserToken: "other-browser" })),
      "sign-in-transaction-invalid",
    );
    // The transaction is spent by the first attempt; replay fails.
    assert.equal(
      await code(h.identity.completeTableauSignIn({ query, browserToken: begun.browserToken })),
      "sign-in-transaction-invalid",
    );

    for (const fault of [
      { nonce: true },
      { signature: true },
      { audience: true },
      { atHash: "wrong" as const },
      { userinfoSubject: true },
      { sessionStatus: 401 },
    ]) {
      tableau.faults = fault;
      assert.equal(
        await code(tableauSignIn(h, tableau, alice)),
        "identity-verification-failed",
        JSON.stringify(fault),
      );
    }
    tableau.faults = { sessionStatus: 503 };
    assert.equal(await code(tableauSignIn(h, tableau, alice)), "tableau-unavailable");
    tableau.faults = {};
    // PKCE: a code exchanged with another verifier is refused by Tableau and the sign-in fails.
    const b2 = await h.identity.beginTableauSignIn({ deploymentId: DEPLOYMENT, returnTo: "/x" });
    const tampered = new URL(b2.authorizationUrl);
    tampered.searchParams.set("code_challenge", pkceChallenge(randomToken()));
    const q2 = tableau.authorize(tampered, alice);
    assert.equal(
      await code(h.identity.completeTableauSignIn({ query: q2, browserToken: b2.browserToken })),
      "identity-verification-failed",
    );
    assert.equal(
      await db.selectFrom("sign_in_sessions").select("id").executeTakeFirst(),
      undefined,
    );
    // Tableau may leave at_hash out of an ID token from the token endpoint; sign-in still succeeds.
    tableau.faults = { atHash: "missing" };
    assert.ok((await tableauSignIn(h, tableau, alice)).cookie);
    tableau.faults = {};
  });

  test("V3 an untrusted site fails with site-not-trusted naming the content URL", async () => {
    const error = await tableauSignIn(h, tableau, {
      ...alice,
      siteId: "site-z",
      siteContentUrl: "zulu",
    }).catch((e) => e);
    assert.equal(error.code, "site-not-trusted");
    assert.match(error.message, /zulu/);
  });

  test("V4 the same username on two sites is two identities", async () => {
    await addSite(db, "test", { deploymentId: DEPLOYMENT, contentUrl: "beta" });
    const one = await tableauSignIn(h, tableau, alice);
    const two = await tableauSignIn(h, tableau, {
      ...alice,
      siteId: "site-b",
      siteContentUrl: "beta",
      userId: "user-a2",
    });
    assert.ok(!sameIdentity(one.session.identity, two.session.identity));
    assert.notEqual(one.session.identityId, two.session.identityId);
    const same = await tableauSignIn(h, tableau, { ...alice, userName: "renamed@example.com" });
    assert.equal(same.session.identityId, one.session.identityId);
  });

  test("V5 trusted site and operator bind on first sign-in and never match by name afterwards", async () => {
    await tableauSignIn(h, tableau, operator);
    const [site] = await listSites(db);
    assert.equal(site?.siteId, "site-a");
    const [op] = await listOperators(db);
    assert.equal(op?.userId, "user-op");
    // The site is renamed in Tableau: trust follows the ID.
    const renamed = await tableauSignIn(h, tableau, { ...alice, siteContentUrl: "alpha-renamed" });
    assert.equal(renamed.session.trustedSiteId, site?.id);
    // A different site that now uses the old content URL is not trusted.
    assert.equal(
      await code(
        tableauSignIn(h, tableau, { ...alice, siteId: "site-imposter", siteContentUrl: "alpha" }),
      ),
      "site-not-trusted",
    );
    // A different user with the bound operator's username is not an operator.
    const imposter = await tableauSignIn(h, tableau, { ...operator, userId: "user-other" });
    assert.equal(await isOperator(db, imposter.session.identity), false);
    assert.equal(
      await isOperator(db, { deploymentId: DEPLOYMENT, siteId: "site-a", userId: "user-op" }),
      true,
    );
  });

  test("V6 no Tableau role grants operator status", async () => {
    const admin = await tableauSignIn(h, tableau, { ...alice, userName: "siteadmin@example.com" });
    assert.equal(await isOperator(db, admin.session.identity), false);
    const session = await h.identity.readSignInSession(admin.cookie);
    assert.ok(session);
    const id = await h.identity.beginOperatorSignIn({
      mode: "popup",
      codeChallenge: pkceChallenge(randomToken()),
    });
    assert.equal(await code(h.identity.prepareOperatorConsent(id, session)), "operator-required");
  });

  test("V7 app sign-in needs the matching proof and a single-use code", async () => {
    const { cookie } = await tableauSignIn(h, tableau, alice);
    const session = await h.identity.readSignInSession(cookie);
    assert.ok(session);
    const proof = randomToken();
    const { transactionId } = await h.identity.startAppSignIn({
      proofHash: pkceChallenge(proof),
      appId: "app-one",
      attribution: {},
    });
    const completion = await h.identity.issueCompletionCode(transactionId, session);
    assert.equal(
      await code(
        h.identity.redeemAppSignIn(transactionId, { code: completion, proof: randomToken() }),
      ),
      "sign-in-transaction-invalid",
    );
    assert.equal(
      await code(h.identity.redeemAppSignIn(transactionId, { code: randomToken(), proof })),
      "sign-in-transaction-invalid",
    );
    const redeemed = await h.identity.redeemAppSignIn(transactionId, { code: completion, proof });
    assert.equal(redeemed.principal.kind, "app");
    assert.equal(redeemed.principal.location.verified, false);
    assert.equal(
      await code(h.identity.redeemAppSignIn(transactionId, { code: completion, proof })),
      "sign-in-transaction-invalid",
    );
    assert.equal(await h.identity.appSignInDelivery(transactionId), undefined);
    const principal = await h.identity.authenticate(redeemed.bearer);
    assert.equal(principal?.appId, "app-one");
    const stored = await db
      .selectFrom("app_sessions")
      .select("bearer_hash")
      .executeTakeFirstOrThrow();
    assert.notEqual(stored.bearer_hash, redeemed.bearer);
  });

  test("V7 app sign-in transactions expire after ten minutes", async () => {
    const { cookie } = await tableauSignIn(h, tableau, alice);
    const session = await h.identity.readSignInSession(cookie);
    assert.ok(session);
    const { transactionId } = await h.identity.startAppSignIn({
      proofHash: pkceChallenge(randomToken()),
      appId: "a",
      attribution: {},
    });
    h.clock.offsetMs = 601_000;
    assert.equal(await h.identity.appSignInDelivery(transactionId), undefined);
    assert.equal(
      await code(h.identity.issueCompletionCode(transactionId, session)),
      "sign-in-transaction-invalid",
    );
  });

  test("V7 restore issues a bearer from a valid restore cookie and refuses once the site is untrusted", async () => {
    const { cookie } = await tableauSignIn(h, tableau, alice);
    const first = await appSignIn(h, cookie);
    const restored = await h.identity.restore(first.restoreToken, {
      appId: "app-two",
      attribution: { workbook: "w2" },
    });
    assert.equal(restored.principal.appId, "app-two");
    assert.equal(restored.principal.identityId, first.principal.identityId);
    assert.equal(
      await code(h.identity.restore(randomToken(), { appId: "app-two" })),
      "sign-in-required",
    );
    assert.equal(
      await code(h.identity.restore(undefined, { appId: "app-two" })),
      "sign-in-required",
    );
    const apps = await h.identity.listApps();
    assert.deepEqual(apps.map((a) => a.appId).sort(), ["app-one", "app-two"]);
    const [site] = await listSites(db);
    await setSiteEnabled(db, "test", site?.id as string, false);
    assert.equal(
      await code(h.identity.restore(first.restoreToken, { appId: "app-two" })),
      "sign-in-required",
    );
    assert.equal(await h.identity.authenticate(restored.bearer), undefined);
    assert.equal(await h.identity.readSignInSession(cookie), undefined);
  });

  test("V7a app and restored bearers never carry operator authority", async () => {
    const { cookie } = await tableauSignIn(h, tableau, operator);
    const app = await appSignIn(h, cookie);
    const restored = await h.identity.restore(app.restoreToken, { appId: "x" });
    assert.equal(await code(h.identity.authenticateOperator(app.bearer)), "operator-required");
    assert.equal(await code(h.identity.authenticateOperator(restored.bearer)), "operator-required");
    const op = await operatorSignIn(h, cookie);
    const principal = await h.identity.authenticateOperator(op.bearer);
    assert.equal(principal.kind, "operator");
    // Operator status is checked against the operators table on every call.
    await addOperator(db, "test", {
      deploymentId: DEPLOYMENT,
      siteContentUrl: "alpha",
      username: "second@example.com",
    });
    const [first] = await listOperators(db);
    await removeOperator(db, "test", first?.id as string);
    assert.equal(await code(h.identity.authenticateOperator(op.bearer)), "operator-required");
  });

  test("operator codes need the PKCE verifier, are single use and need consent", async () => {
    const { cookie } = await tableauSignIn(h, tableau, operator);
    const session = await h.identity.readSignInSession(cookie);
    assert.ok(session);
    const verifier = randomToken();
    const id = await h.identity.beginOperatorSignIn({
      mode: "loopback",
      redirectUri: "http://127.0.0.1:5000/cb",
      codeChallenge: pkceChallenge(verifier),
      state: "s1",
    });
    assert.equal(
      await code(h.identity.approveOperatorSignIn(id, randomToken(), session)),
      "sign-in-transaction-invalid",
    );
    const { consent } = await h.identity.prepareOperatorConsent(id, session);
    const approved = await h.identity.approveOperatorSignIn(id, consent, session);
    assert.equal(approved.redirectUri, "http://127.0.0.1:5000/cb");
    assert.equal(approved.state, "s1");
    assert.equal(
      await code(h.identity.redeemOperatorCode({ code: approved.code, verifier: randomToken() })),
      "sign-in-transaction-invalid",
    );
    await h.identity.redeemOperatorCode({ code: approved.code, verifier });
    assert.equal(
      await code(h.identity.redeemOperatorCode({ code: approved.code, verifier })),
      "sign-in-transaction-invalid",
    );
    assert.equal(
      await code(
        h.identity.beginOperatorSignIn({
          mode: "loopback",
          redirectUri: "https://evil.example/cb",
          codeChallenge: pkceChallenge(verifier),
        }),
      ),
      "invalid-request",
    );
  });

  test("operator approval and denial share consent binding and one-time consumption", async () => {
    const first = await tableauSignIn(h, tableau, operator);
    const second = await tableauSignIn(h, tableau, operator);
    const start = async () => {
      const id = await h.identity.beginOperatorSignIn({
        mode: "loopback",
        redirectUri: "http://127.0.0.1:5000/cb",
        codeChallenge: pkceChallenge(randomToken()),
        state: "bound-state",
      });
      const { consent } = await h.identity.prepareOperatorConsent(id, first.session);
      return { id, consent };
    };
    for (const decision of ["approveOperatorSignIn", "denyOperatorSignIn"] as const) {
      const { id, consent } = await start();
      assert.equal(
        await code(h.identity[decision](id, consent, second.session)),
        "sign-in-transaction-invalid",
      );
      const renewed = await h.identity.prepareOperatorConsent(id, first.session);
      assert.equal(
        await code(h.identity[decision](id, consent, first.session)),
        "sign-in-transaction-invalid",
      );
      const result = await h.identity[decision](id, renewed.consent, first.session);
      assert.equal(result.redirectUri, "http://127.0.0.1:5000/cb");
      assert.equal(result.state, "bound-state");
      const row = await db
        .selectFrom("operator_sign_ins")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      assert.equal(row.consent_hash, null);
      assert.equal(row.code_hash === null, decision === "denyOperatorSignIn");
      assert.equal(row.redeemed_at !== null, decision === "denyOperatorSignIn");
      assert.equal(
        await code(h.identity[decision](id, renewed.consent, first.session)),
        "sign-in-transaction-invalid",
      );
    }
    const { id, consent } = await start();
    const decisions = await Promise.allSettled([
      h.identity.approveOperatorSignIn(id, consent, first.session),
      h.identity.denyOperatorSignIn(id, consent, first.session),
    ]);
    assert.equal(decisions.filter((result) => result.status === "fulfilled").length, 1);
    const lost = decisions.find((result) => result.status === "rejected");
    assert.ok(lost?.status === "rejected" && lost.reason instanceof ServiceError);
    assert.equal(lost.reason.code, "sign-in-transaction-invalid");
  });

  test("Unicode character limits accept exact emoji boundaries and reject one character over", async () => {
    const appId = `${"a".repeat(199)}🚀`;
    const title = `${"w".repeat(999)}🚀`;
    const attribution = readAttribution(
      `https://tableau.example/#/site/alpha/views/${encodeURIComponent(title)}/${encodeURIComponent(title)}`,
    );
    assert.equal(attribution.workbook, title);
    assert.equal(attribution.view, title);
    const { session } = await tableauSignIn(h, tableau, alice);
    const proof = randomToken();
    const started = await h.identity.startAppSignIn({
      appId,
      attribution,
      proofHash: pkceChallenge(proof),
    });
    const completion = await h.identity.issueCompletionCode(started.transactionId, session);
    const issued = await h.identity.redeemAppSignIn(started.transactionId, {
      code: completion,
      proof,
    });
    assert.equal(issued.principal.appId, appId);
    assert.equal(issued.principal.attribution.workbook, title);
    assert.equal(issued.principal.attribution.view, title);
    assert.equal(
      await code(
        h.identity.startAppSignIn({
          appId: `${"a".repeat(200)}🚀`,
          proofHash: pkceChallenge(proof),
        }),
      ),
      "invalid-request",
    );
    for (const field of ["siteContentUrl", "workbook", "view"] as const) {
      assert.ok(
        (
          await h.identity.startAppSignIn({
            appId: "boundary",
            attribution: { [field]: title },
            proofHash: pkceChallenge(proof),
          })
        ).transactionId,
      );
      assert.equal(
        await code(
          h.identity.startAppSignIn({
            appId: "boundary",
            attribution: { [field]: `${"w".repeat(1000)}🚀` },
            proofHash: pkceChallenge(proof),
          }),
        ),
        "invalid-request",
      );
    }
  });

  test("supplementary Unicode labels survive ordinary app sign-in attribution", async () => {
    const { session } = await tableauSignIn(h, tableau, alice);
    const proof = randomToken();
    const started = await h.identity.startAppSignIn({
      proofHash: pkceChallenge(proof),
      appId: "Data App 🚀",
      attribution: { workbook: "Quarterly results 📈", view: "Sales 😀" },
    });
    const completion = await h.identity.issueCompletionCode(started.transactionId, session);
    const redeemed = await h.identity.redeemAppSignIn(started.transactionId, {
      code: completion,
      proof,
    });
    assert.equal(redeemed.principal.appId, "Data App 🚀");
    assert.deepEqual(redeemed.principal.attribution, {
      workbook: "Quarterly results 📈",
      view: "Sales 😀",
    });
    for (const workbook of ["line\nbreak", "unpaired\ud800"])
      assert.equal(
        await code(
          h.identity.startAppSignIn({
            proofHash: pkceChallenge(randomToken()),
            appId: "valid",
            attribution: { workbook },
          }),
        ),
        "invalid-request",
      );
  });

  test("mistyped operator and site IDs return field errors without mutating directory data", async () => {
    const sites = await listSites(db);
    const operators = await listOperators(db);
    for (const request of [
      setSiteEnabled(db, "test", "mistyped", false),
      removeSite(db, "test", "mistyped"),
      removeOperator(db, "test", "mistyped"),
    ]) {
      await assert.rejects(
        request,
        (error: unknown) =>
          error instanceof ServiceError && error.status === 400 && error.fields?.[0]?.path === "id",
      );
    }
    assert.deepEqual(await listSites(db), sites);
    assert.deepEqual(await listOperators(db), operators);
  });

  test("concurrent verified first sign-ins share the winning trusted-site binding", async () => {
    let pending!: Promise<unknown[]>;
    await db.transaction().execute(async (holder) => {
      await holder.selectFrom("trusted_sites").select("id").forUpdate().execute();
      pending = Promise.all([
        tableauSignIn(h, tableau, alice),
        tableauSignIn(h, tableau, {
          ...alice,
          userId: "second-user",
          userName: "second@example.com",
        }),
      ]);
      for (let i = 0; ; i++) {
        const waiting = await sql<{
          n: string;
        }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
          db,
        );
        if (Number(waiting.rows[0]?.n) >= 2) break;
        assert.ok(i < 100, "both first sign-ins reached the binding lock");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    assert.equal((await pending).length, 2);
    assert.equal((await listSites(db))[0]?.siteId, alice.siteId);
    assert.equal(
      (await db.selectFrom("audit").select("id").where("action", "=", "site.bind").execute())
        .length,
      1,
    );
  });

  test("child bearer and restore expiry stay bounded after a later policy increase and maintenance", async () => {
    const parent = await tableauSignIn(h, tableau, alice);
    const shorter = await identityHarness(db, tableau, { signInLimitSeconds: 3 * 86400 });
    const longer = await identityHarness(db, tableau, { signInLimitSeconds: 14 * 86400 });
    try {
      shorter.clock.offsetMs = 86400_000;
      const child = await appSignIn(shorter, parent.cookie);
      const expiry = parent.session.verifiedAt.getTime() + 3 * 86400_000;
      assert.equal(child.principal.expiresAt.getTime(), expiry);
      longer.clock.offsetMs = 2 * 86400_000;
      assert.equal((await longer.identity.authenticate(child.bearer))?.expiresAt.getTime(), expiry);
      assert.equal(
        (await longer.identity.sessionUntil(child.principal.sessionId))?.getTime(),
        expiry,
      );
      const restored = await longer.identity.restore(child.restoreToken, { appId: "returned-app" });
      assert.equal(restored.principal.expiresAt.getTime(), expiry);
      assert.equal(
        (
          await db
            .selectFrom("app_sessions")
            .select("expires_at")
            .where("id", "=", restored.principal.sessionId)
            .executeTakeFirstOrThrow()
        ).expires_at.getTime(),
        expiry,
      );
      longer.clock.offsetMs = 4 * 86400_000;
      const expired = async () => {
        assert.equal(await longer.identity.authenticate(child.bearer), undefined);
        assert.equal(await longer.identity.authenticate(restored.bearer), undefined);
        assert.equal(await longer.identity.sessionUntil(child.principal.sessionId), undefined);
        assert.equal(
          await code(longer.identity.restore(child.restoreToken, { appId: "expired-app" })),
          "sign-in-required",
        );
        assert.equal(
          (await longer.identity.readSignInSession(parent.cookie))?.expiresAt.getTime(),
          parent.session.expiresAt.getTime(),
        );
      };
      await expired();
      const maintenance = new Maintenance({
        db,
        jobs: { cleanup: async () => ({ results: 0, records: 0 }) },
        clock: longer.clock,
        log: new Log(() => {}),
      });
      const removed = await maintenance.run();
      assert.equal(removed.restore_tokens, 1);
      assert.equal(removed.app_sessions, 2);
      await expired();
    } finally {
      await shorter.close();
      await longer.close();
    }
  });

  test("changing the sign-in interval never extends issued expiry and reports reductions consistently", async () => {
    const { cookie, session } = await tableauSignIn(h, tableau, alice);
    const app = await appSignIn(h, cookie);
    const longer = await identityHarness(db, tableau, { signInLimitSeconds: 14 * 86400 });
    const shorter = await identityHarness(db, tableau, { signInLimitSeconds: 3 * 86400 });
    try {
      longer.clock.offsetMs = 6 * 86400_000;
      assert.equal(
        (await longer.identity.authenticate(app.bearer))?.expiresAt.getTime(),
        session.expiresAt.getTime(),
      );
      const reduced = await shorter.identity.authenticate(app.bearer);
      assert.equal(reduced?.expiresAt.getTime(), session.verifiedAt.getTime() + 3 * 86400_000);
      longer.clock.offsetMs = 8 * 86400_000;
      assert.equal(await longer.identity.authenticate(app.bearer), undefined);
      assert.equal(await longer.identity.readSignInSession(cookie), undefined);
      assert.equal(
        await code(longer.identity.restore(app.restoreToken, { appId: "x" })),
        "sign-in-required",
      );
      shorter.clock.offsetMs = 4 * 86400_000;
      assert.equal(await shorter.identity.authenticate(app.bearer), undefined);
    } finally {
      await longer.close();
      await shorter.close();
    }
  });

  test("V8 the sign-in limit is enforced and only a Tableau sign-in moves it", async () => {
    const { cookie, session } = await tableauSignIn(h, tableau, alice);
    const app = await appSignIn(h, cookie);
    h.clock.offsetMs = 6 * 86400_000;
    const restored = await h.identity.restore(app.restoreToken, { appId: "x" });
    assert.equal(restored.principal.expiresAt.getTime(), session.expiresAt.getTime());
    await appSignIn(h, cookie);
    const identityRow = await db
      .selectFrom("identities")
      .select("last_verified_at")
      .executeTakeFirstOrThrow();
    assert.equal(identityRow.last_verified_at.getTime(), session.verifiedAt.getTime());
    h.clock.offsetMs = 7 * 86400_000 + 1000;
    assert.equal(await h.identity.authenticate(app.bearer), undefined);
    assert.equal(await h.identity.authenticate(restored.bearer), undefined);
    assert.equal(
      await code(h.identity.restore(app.restoreToken, { appId: "x" })),
      "sign-in-required",
    );
    assert.equal(await h.identity.readSignInSession(cookie), undefined);
    const fresh = await tableauSignIn(h, tableau, alice);
    assert.ok(fresh.session.verifiedAt.getTime() > session.verifiedAt.getTime());
  });

  test("revoking an identity's sessions ends every bearer and restore cookie", async () => {
    const { cookie, session } = await tableauSignIn(h, tableau, alice);
    const app = await appSignIn(h, cookie);
    assert.equal(await h.identity.revokeSessions("op", session.identity), 1);
    assert.equal(await h.identity.authenticate(app.bearer), undefined);
    assert.equal(
      await code(h.identity.restore(app.restoreToken, { appId: "x" })),
      "sign-in-required",
    );
  });

  test("the last operator cannot be removed and bootstrap is applied once", async () => {
    const [only] = await listOperators(db);
    assert.equal(await code(removeOperator(db, "test", only?.id as string)), "last-operator");
    const again = await identityHarness(db, tableau, {
      site: "other",
      operator: { site: "other", username: "x" },
    });
    await again.close();
    assert.equal((await listSites(db)).length, 1);
    assert.equal((await listOperators(db)).length, 1);
    const line = again.lines.find((l) => l.includes("bootstrap entries ignored"));
    assert.ok(line);
    assert.match(line, /firstSite/);
    assert.match(line, /firstOperator/);
  });

  test("app declarations are labels with printable limits only", async () => {
    assert.equal(
      await code(h.identity.startAppSignIn({ proofHash: "short", appId: "" })),
      "invalid-request",
    );
    const ok = await h.identity.startAppSignIn({
      proofHash: pkceChallenge("p"),
      appId: "Any Label ✓ 1",
      attribution: { view: "Sheet 1" },
    });
    assert.ok(ok.transactionId);
  });
});

test("initial operator must name a trusted bootstrap site but populated restarts ignore the names", async (t) => {
  for (const overrides of [{ deploymentId: "other" }, { siteContentUrl: "beta" }]) {
    const database = await freshDatabase();
    t.after(() => database.close());
    const bootstrap = {
      deployments: [DEPLOYMENT, "other"].map((id) => ({
        id,
        kind: "tableau-cloud",
        podOrigin: "https://pod.online.tableau.com",
      })),
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: "Alpha" },
      firstOperator: { deploymentId: DEPLOYMENT, siteContentUrl: "alpha", username: "operator" },
    };
    const mismatched = parseBootstrap({
      ...bootstrap,
      firstOperator: { ...bootstrap.firstOperator, ...overrides },
    });
    const log = new Log(() => {});
    assert.equal(await code(applyBootstrap(database.db, mismatched, log)), "invalid-bootstrap");
    assert.deepEqual(await listSites(database.db), [], "failed setup rolls back its trusted site");
    assert.deepEqual(await listOperators(database.db), []);
    await applyBootstrap(database.db, parseBootstrap(bootstrap), log);
    const sites = await listSites(database.db);
    const operators = await listOperators(database.db);
    await applyBootstrap(database.db, mismatched, log);
    assert.deepEqual(await listSites(database.db), sites);
    assert.deepEqual(await listOperators(database.db), operators);
  }
});

test("identity fixture defaults its operator to the selected site and preserves explicit bootstrap names", async (t) => {
  const database = await freshDatabase();
  t.after(() => database.close());
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const explicit = { site: "beta", operator: { site: "alpha", username: "operator" } };
  assert.equal(await code(identityHarness(database.db, tableau, explicit)), "invalid-bootstrap");
  const first = await identityHarness(database.db, tableau, { site: "beta" });
  t.after(() => first.close());
  const sites = await listSites(database.db);
  const operators = await listOperators(database.db);
  assert.equal(sites[0]?.contentUrl, "beta");
  assert.equal(operators[0]?.siteContentUrl, "beta");
  const second = await identityHarness(database.db, tableau, explicit);
  t.after(() => second.close());
  assert.deepEqual(await listSites(database.db), sites);
  assert.deepEqual(await listOperators(database.db), operators);
});
