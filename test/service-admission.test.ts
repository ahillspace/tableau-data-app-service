import assert from "node:assert/strict";
import { after, before, type TestContext, test } from "node:test";
import Fastify from "fastify";
import { sql } from "kysely";
import { SIGN_IN_COOKIE } from "../src/http/cookies.ts";
import { identityRoutes } from "../src/http/routes/identity.ts";
import type { Services } from "../src/http/services.ts";
import {
  type AdmissionPolicy,
  activateAdmission,
  InstallationAdmission,
  loadAdmissionPolicy,
} from "../src/identity/admission.ts";
import { addSite, setSiteEnabled } from "../src/identity/directory.ts";
import type { GroupCheck } from "../src/identity/tableau-membership.ts";
import type { Bootstrap } from "../src/platform/bootstrap.ts";
import { systemClock } from "../src/platform/clock.ts";
import { Log } from "../src/platform/log.ts";
import { pkceChallenge, randomToken } from "../src/platform/secrets.ts";
import { freshDatabase } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

const viewer = {
  userName: "Alex@example.org",
  userId: "11111111-1111-4111-8111-111111111111",
  siteContentUrl: "alpha",
  siteId: "22222222-2222-4222-8222-222222222222",
};
const site = { deploymentId: DEPLOYMENT, siteId: viewer.siteId };
const log = new Log(() => {});
const denied = { status: 403, code: "admission-denied" };
const unavailable = { status: 503, code: "admission-unavailable" };
let tableau: TableauStandIn;
let bootstrap: Bootstrap;
before(async () => {
  tableau = await new TableauStandIn().start();
  bootstrap = {
    deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
    firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
    firstOperator: {
      deploymentId: DEPLOYMENT,
      siteContentUrl: "alpha",
      username: "op@example.com",
    },
  };
});
after(() => tableau.close());

function named(...usernames: string[]) {
  return loadAdmissionPolicy(
    {
      TDAS_ADMISSION_POLICY: JSON.stringify({ sites: [{ ...site, usernames }] }),
    },
    bootstrap,
    log,
  );
}

function groups() {
  return loadAdmissionPolicy(
    {
      TDAS_ADMISSION_POLICY: JSON.stringify({
        sites: [{ ...site, usernames: ["Sam@example.org"], groups: ["TDAS", "Team B"] }],
      }),
      TDAS_ADMISSION_VDS: JSON.stringify({
        sites: [
          {
            ...site,
            datasourceId: "33333333-3333-4333-8333-333333333333",
            clientId: "test-client",
            secretId: "test-key",
            secret: "test-secret",
          },
        ],
      }),
    },
    bootstrap,
    log,
  );
}

async function installation(t: TestContext) {
  const { db, close } = await freshDatabase();
  t.after(close);
  async function replica(policy: AdmissionPolicy, checkGroups?: GroupCheck) {
    const admission = new InstallationAdmission({
      db,
      log,
      clock: systemClock,
      policy,
      ...(checkGroups && { checkGroups }),
    });
    const h = await identityHarness(db, tableau, { admission });
    t.after(h.close);
    return h;
  }
  return { db, replica };
}

test("a present policy must be complete and valid before startup", () => {
  const valid = { ...site, usernames: [viewer.userName] };
  for (const raw of [
    "",
    "{",
    "null",
    "{}",
    '{"sites":[]}',
    ...[
      [site],
      [valid, valid],
      [{ ...valid, deploymentId: "other" }],
      [{ ...valid, extra: true }],
      [{ ...site, usernames: [" "] }],
      [{ ...site, usernames: [] }],
      [{ ...site, groups: ["TDAS"] }],
    ].map((sites) => JSON.stringify({ sites })),
  ]) {
    assert.throws(
      () => loadAdmissionPolicy({ TDAS_ADMISSION_POLICY: raw }, bootstrap, log),
      {
        code: "invalid-admission-policy",
      },
      raw,
    );
  }
  assert.equal(named("Alex", "Sam").revision, named("Sam", "Alex").revision);
  assert.notEqual(named("Alex").revision, named("alex").revision);
});

test("activation requires fresh named binding, and a stale replica cannot reopen access", async (t) => {
  const { db, replica } = await installation(t);
  const defaults = loadAdmissionPolicy({}, bootstrap, log);
  const original = await replica(defaults);
  const signed = await tableauSignIn(original, tableau, viewer);
  const app = await appSignIn(original, signed.cookie);
  const policy = named(viewer.userName);
  const current = await replica(policy);
  await assert.rejects(current.identity.admission.isRestricted(), unavailable);
  await activateAdmission(db, policy);
  assert.equal(await current.identity.admission.isRestricted(), true);
  await assert.rejects(original.identity.admission.isRestricted(), unavailable);
  await assert.rejects(original.identity.authenticate(app.bearer), unavailable);
  await assert.rejects(current.identity.authenticate(app.bearer), denied);
  await assert.rejects(current.identity.restore(app.restoreToken, { appId: "forged" }), denied);
  // An old sign-in cookie must still let the viewer start an interactive login.
  const api = Fastify();
  t.after(() => api.close());
  identityRoutes(api, { identity: current.identity, publicOrigin: SERVICE_ORIGIN } as Services);
  const { transactionId } = await current.identity.startAppSignIn({
    appId: "browser",
    proofHash: pkceChallenge(randomToken()),
  });
  const page = await api.inject({
    url: "/sign-in/" + transactionId,
    cookies: { [SIGN_IN_COOKIE]: signed.cookie },
  });
  assert.equal(page.statusCode, 302);
  assert.equal(new URL(page.headers.location as string).origin, tableau.origin);
  await tableauSignIn(current, tableau, viewer);
  assert.equal(
    (await current.identity.authenticate(app.bearer))?.identityId,
    signed.session.identityId,
  );
  await assert.rejects(current.identity.authenticateOperator(app.bearer), {
    code: "operator-required",
  });
  await activateAdmission(db, defaults);
  assert.equal(await original.identity.admission.isRestricted(), false);
  assert.ok(await original.identity.authenticate(app.bearer));
  await assert.rejects(current.identity.authenticate(app.bearer), unavailable);
  await activateAdmission(db, policy);
  await assert.rejects(current.identity.authenticate(app.bearer), denied);
  await db.deleteFrom("admission_policy").execute();
  await assert.rejects(current.identity.admission.isRestricted(), unavailable);
  await assert.rejects(current.identity.authenticate(app.bearer), unavailable);
});

test("user grants follow the verified ID until one activation removes the name", async (t) => {
  const { db, replica } = await installation(t);
  const policy = named(viewer.userName);
  const h = await replica(policy);
  await activateAdmission(db, policy);
  const replacement = { ...viewer, userId: "new-account" };
  await assert.rejects(
    tableauSignIn(h, tableau, { ...replacement, userName: viewer.userName.toLowerCase() }),
    denied,
  );
  await addSite(db, "test", { deploymentId: DEPLOYMENT, contentUrl: "beta" });
  await assert.rejects(
    tableauSignIn(h, tableau, { ...viewer, siteContentUrl: "beta", siteId: "other-site" }),
    denied,
  );
  const first = await tableauSignIn(h, tableau, viewer);
  const retained = named(viewer.userName, "B@example.org");
  await activateAdmission(db, retained);
  const next = await replica(retained);
  const renamed = await tableauSignIn(next, tableau, {
    ...viewer,
    userName: "AlexNew@example.org",
  });
  assert.equal(renamed.session.identityId, first.session.identityId);
  await assert.rejects(tableauSignIn(next, tableau, replacement), denied);
  await activateAdmission(db, named("B@example.org"));
  await activateAdmission(db, policy);
  const readded = await tableauSignIn(h, tableau, replacement);
  assert.equal(readded.session.identity.userId, replacement.userId);
  await assert.rejects(h.identity.readSignInSession(first.cookie), denied);
});

test("competing verified accounts cannot both bind one named entry", async (t) => {
  const { db, replica } = await installation(t);
  const policy = named(viewer.userName);
  const h = await replica(policy);
  await activateAdmission(db, policy);
  const attempts = await Promise.allSettled([
    tableauSignIn(h, tableau, viewer),
    tableauSignIn(h, tableau, { ...viewer, userId: "competitor" }),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  const refusal = attempts.find((result) => result.status === "rejected");
  assert.equal(refusal?.reason.code, "admission-denied");
  assert.equal((await db.selectFrom("sign_in_sessions").select("id").execute()).length, 1);
});

test("member and nonmember decisions are shared across replicas and never extended on outage", async (t) => {
  const { db, replica } = await installation(t);
  const policy = groups();
  await activateAdmission(db, policy);
  const observed: string[] = [];
  let result: boolean | undefined = true;
  const check: GroupCheck = async (subject, names) => {
    observed.push(subject.identity.userId);
    assert.deepEqual(names, ["TDAS", "Team B"]);
    if (result === undefined) throw new Error("unreachable");
    return result;
  };
  const first = await replica(policy, check);
  const second = await replica(policy, check);
  const signed = await tableauSignIn(first, tableau, viewer);
  const issued = await appSignIn(first, signed.cookie);
  const until = await second.identity.sessionUntil(issued.principal.sessionId);
  assert.ok(until && until.getTime() <= Date.now() + 300_000 && until.getTime() > Date.now());
  await tableauSignIn(second, tableau, { ...viewer, userName: "Sam@example.org", userId: "other" });
  assert.deepEqual(observed, [viewer.userId]);

  const expire = () =>
    sql`update admission_decisions set expires_at = clock_timestamp()`.execute(db);
  await expire();
  result = false;
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      assert.rejects((i % 2 ? first : second).identity.authenticate(issued.bearer), denied),
    ),
  );
  await assert.rejects(
    second.identity.restore(issued.restoreToken, { appId: "other-app" }),
    denied,
  );
  await assert.rejects(first.identity.sessionUntil(issued.principal.sessionId), denied);
  assert.equal(observed.length, 2);

  await expire();
  result = undefined;
  await assert.rejects(first.identity.authenticate(issued.bearer), unavailable);
  result = true;
  const restored = await second.identity.restore(issued.restoreToken, { appId: "restored" });
  assert.equal(restored.principal.expiresAt.getTime(), issued.principal.expiresAt.getTime());
  assert.equal(observed.length, 4);
  await activateAdmission(db, policy);
  result = false;
  await assert.rejects(tableauSignIn(first, tableau, viewer), denied);
  await assert.rejects(tableauSignIn(second, tableau, viewer), denied);
  assert.equal(observed.length, 5);
});

test("only continuous named access preserves delegated work through a restricted activation", async (t) => {
  const { db, replica } = await installation(t);
  const current = named(viewer.userName);
  await activateAdmission(db, current);
  const auth = await replica(current);
  const { cookie } = await tableauSignIn(auth, tableau, viewer);
  const { principal } = await appSignIn(auth, cookie);
  const delegate = () => auth.identity.admission.withDelegation(principal, async (id) => id);
  const initial = await delegate();
  await activateAdmission(db, named(viewer.userName, "Sam@example.org"));
  await activateAdmission(db, current);
  assert.equal(await delegate(), initial);

  // Nobody checks the excluded author's membership while the new rule is active.
  await activateAdmission(db, groups());
  const restored = loadAdmissionPolicy({}, bootstrap, log);
  await activateAdmission(db, restored);
  const replicaAfterRollback = await replica(restored);
  const next = await replicaAfterRollback.identity.admission.withDelegation(
    principal,
    async (id) => id,
  );
  assert.notEqual(next, initial);
});

test("delegated work survives a temporary outage and ends on group removal or site disable", async (t) => {
  const { db, replica } = await installation(t);
  const policy = groups();
  await activateAdmission(db, policy);
  let result: boolean | undefined = true;
  const auth = await replica(policy, async () => {
    if (result === undefined) throw new Error("offline");
    return result;
  });
  const { cookie } = await tableauSignIn(auth, tableau, viewer);
  const { principal, bearer } = await appSignIn(auth, cookie);
  const delegate = () => auth.identity.admission.withDelegation(principal, async (id) => id);
  const expire = () => sql`update admission_decisions set expires_at=clock_timestamp()`.execute(db);
  const initial = await delegate();
  await expire();
  result = undefined;
  await assert.rejects(delegate(), unavailable);
  result = true;
  assert.equal(await delegate(), initial);

  await expire();
  result = false;
  await assert.rejects(auth.identity.authenticate(bearer), denied);
  await expire();
  result = true;
  const renewed = await delegate();
  assert.notEqual(renewed, initial);
  await setSiteEnabled(db, "host", principal.trustedSiteId, false);
  await setSiteEnabled(db, "host", principal.trustedSiteId, true);
  assert.notEqual(await delegate(), renewed);
});

for (const method of ["bearer", "interactive"]) {
  test(`concurrent ${method} refreshes share an outage without extending access`, async (t) => {
    const { db, replica } = await installation(t);
    const policy = groups();
    await activateAdmission(db, policy);
    const initial = await replica(policy, async () => true);
    const { cookie } = await tableauSignIn(initial, tableau, viewer);
    const issued = await appSignIn(initial, cookie);
    await sql`update admission_decisions set expires_at = clock_timestamp()`.execute(db);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const offline: GroupCheck = async () => {
      calls++;
      entered.resolve();
      await release.promise;
      throw new Error("offline");
    };
    const check = (h: typeof initial) =>
      assert.rejects(
        method === "bearer"
          ? h.identity.authenticate(issued.bearer)
          : tableauSignIn(h, tableau, viewer),
        unavailable,
      );
    const first = check(await replica(policy, offline));
    await Promise.race([entered.promise, first.then(() => assert.fail("refresh did not run"))]);
    const second = check(await replica(policy, offline));
    try {
      for (let i = 0; ; i++) {
        const waiting = await sql`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and wait_event = 'advisory'`.execute(db);
        if (waiting.rows.length) break;
        assert.ok(i < 100, "the second request waited for shared evidence");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    assert.equal(calls, 1);
  });
}

test("a grant refresh is visible to another replica before publication and survives rollback", async (t) => {
  const { db, replica } = await installation(t);
  const policy = groups();
  await activateAdmission(db, policy);
  let checks = 0;
  const check = async () => {
    checks++;
    return true;
  };
  const first = await replica(policy, check);
  const second = await replica(policy, check);
  const { session } = await tableauSignIn(first, tableau, viewer);
  await sql`update admission_decisions set expires_at = clock_timestamp()`.execute(db);
  const failure = new Error("publication failed");
  await assert.rejects(
    first.identity.admission.withGrant(session, async () => {
      await second.identity.admission.require(session);
      throw failure;
    }),
    failure,
  );
  await second.identity.admission.require(session);
  assert.equal(checks, 2);
});

test("an operator and pending app and operator codes obey the current policy", async (t) => {
  const { db, replica } = await installation(t);
  const defaults = await replica(loadAdmissionPolicy({}, bootstrap, log));
  const account = { ...viewer, userName: "op@example.com" };
  const { cookie, session } = await tableauSignIn(defaults, tableau, account);
  const issued = await operatorSignIn(defaults, cookie);
  const proof = randomToken();
  const app = await defaults.identity.startAppSignIn({
    appId: "app",
    proofHash: pkceChallenge(proof),
  });
  const appCode = await defaults.identity.issueCompletionCode(app.transactionId, session);
  const op = await defaults.identity.beginOperatorSignIn({
    mode: "popup",
    codeChallenge: pkceChallenge(proof),
  });
  const { consent } = await defaults.identity.prepareOperatorConsent(op, session);
  const { code } = await defaults.identity.approveOperatorSignIn(op, consent, session);
  const policy = named("different@example.com");
  const h = await replica(policy);
  await activateAdmission(db, policy);
  await assert.rejects(h.identity.authenticateOperator(issued.bearer), denied);
  await assert.rejects(h.identity.prepareOperatorConsent(op, session), denied);
  await assert.rejects(h.identity.redeemOperatorCode({ code, verifier: proof }), denied);
  await assert.rejects(
    h.identity.redeemAppSignIn(app.transactionId, { code: appCode, proof }),
    denied,
  );
  assert.equal((await db.selectFrom("app_sessions").select("id").execute()).length, 1);
});

test("worker admission holds current site and policy through publication", async (t) => {
  const { db, replica } = await installation(t);
  const h = await replica(loadAdmissionPolicy({}, bootstrap, log));
  const { session } = await tableauSignIn(h, tableau, viewer);
  const admission = h.identity.admission;
  await db.transaction().execute(async (tx) => {
    await admission.requireStored(session.identityId, session.trustedSiteId, tx);
    for (const table of ["admission_policy", "trusted_sites"]) {
      await assert.rejects(sql`select * from ${sql.table(table)} for update nowait`.execute(db), {
        code: "55P03",
      });
    }
  });
  await setSiteEnabled(db, "test", session.trustedSiteId, false);
  await assert.rejects(admission.requireStored(session.identityId, session.trustedSiteId), {
    status: 403,
    code: "site-not-trusted",
  });
});
