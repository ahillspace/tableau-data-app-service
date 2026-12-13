import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  activateAdmission,
  InstallationAdmission,
  loadAdmissionPolicy,
} from "../src/identity/admission.ts";
import {
  loadMembership,
  membershipRevision,
  tableauMembership,
  verifyMembership,
} from "../src/identity/tableau-membership.ts";
import { systemClock } from "../src/platform/clock.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { freshDatabase } from "./support/db.ts";
import { json, readBody, standIn } from "./support/https.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  tableauSignIn,
  testOutbound,
} from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

const site = { deploymentId: DEPLOYMENT, siteId: "11111111-1111-4111-8111-111111111111" };
const member = {
  userId: "22222222-2222-4222-8222-222222222222",
  username: "signed-in@example.org",
};
const nonmember = { userId: "33333333-3333-4333-8333-333333333333", username: "other@example.org" };
const pair = { ...site, siteContentUrl: "east", member, nonmember };
const account = {
  identity: { ...site, userId: member.userId },
  siteContentUrl: pair.siteContentUrl,
  userName: member.username,
};
const rule = { ...site, groups: ["Author's team", 'Team "B"'] };
const connection = {
  ...site,
  datasourceId: "44444444-4444-4444-8444-444444444444",
  clientId: "client-id",
  secretId: "key-id",
  secret: "synthetic-signing-secret",
};
const env = { TDAS_ADMISSION_VDS: JSON.stringify({ sites: [connection] }) };
const cloud = {
  id: site.deploymentId,
  kind: "tableau-cloud",
  podOrigin: "https://pod.example",
} as const;
const quiet = new Log(() => {});
const signIn = "/api/3.30/auth/signin";
const signOut = "/api/3.30/auth/signout";
const functions = "/api/v1/vizql-data-service/list-supported-functions";
const query = "/api/v1/vizql-data-service/query-datasource";
const credentials = (userId: string, token: string) => ({
  token,
  site: { id: site.siteId, contentUrl: pair.siteContentUrl },
  user: { id: userId },
});

test("group admission requires a single deployment-bound source and keeps its signing secret private", () => {
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  assert.deepEqual(loadMembership({}, [cloud], [], log), []);
  const settings = loadMembership(env, [cloud], [rule], log);
  log.error("unexpected original text", { detail: connection.secret });
  assert.equal(lines.join("").includes(connection.secret), false);
  const revision = membershipRevision(settings);
  assert.equal(JSON.stringify(revision).includes(connection.secret), false);
  assert.deepEqual(
    revision,
    membershipRevision(settings.map((c) => ({ ...c, secret: "rotated" }))),
  );
  assert.notDeepEqual(
    revision,
    membershipRevision(settings.map((c) => ({ ...c, podOrigin: "https://new.example" }))),
  );
  for (const invalid of [
    undefined,
    "",
    "{",
    JSON.stringify({ sites: [] }),
    ...[
      [connection, connection],
      [{ ...connection, secret: "" }],
      [{ ...connection, siteId: nonmember.userId }],
      [{ ...connection, datasourceId: "invalid" }],
      [{ ...connection, podOrigin: "https://different.example" }],
    ].map((sites) => JSON.stringify({ sites })),
  ]) {
    assert.throws(
      () => loadMembership({ TDAS_ADMISSION_VDS: invalid }, [cloud], [rule], log),
      (error) => {
        assert.ok(error instanceof ServiceError && error.code === "invalid-admission-policy");
        assert.equal(JSON.stringify(error.toBody()).includes(connection.secret), false);
        return true;
      },
    );
  }
  assert.throws(() => loadMembership(env, [], [rule], log));
  assert.throws(() => loadMembership(env, [cloud], [], log));
});

test("activation proves opposite decisions for two viewers with isolated signed Cloud sessions", async (t) => {
  const requests: { path: string; auth: string | undefined; body: string }[] = [];
  const groups = ["USERS+", "USERS%2B", "R&D / 100%", "Équipe d'été", `Author's "team"`];
  const probe = { ...site, groups };
  const people = [member, nonmember];
  let index = 0;
  const pod = await standIn(async (req, res) => {
    const body = (await readBody(req)).toString();
    const path = req.url!;
    requests.push({ path, auth: req.headers["x-tableau-auth"] as string | undefined, body });
    const viewer = people[index]!;
    if (path === signIn)
      return json(res, 200, { credentials: credentials(viewer.userId, "issued-" + index) });
    if (path === functions)
      return json(res, 200, [
        { name: "USERNAME", overloads: [] },
        { name: "ISMEMBEROF", overloads: [] },
      ]);
    if (path === query)
      return json(res, 200, {
        data: [[viewer.username, ...groups.map((name) => index === 0 && name === "USERS%2B")]],
      });
    if (path === signOut) {
      index++;
      res.writeHead(204);
      res.end();
      return;
    }
    return json(res, 404, {});
  });
  t.after(() => pod.close());
  const out = testOutbound();
  t.after(() => out.close());
  const settings = loadMembership(env, [{ ...cloud, podOrigin: pod.origin }], [probe], quiet);
  const check = tableauMembership(settings, out.fetcher(true), quiet);
  await verifyMembership([probe], check, { sites: [pair] });
  assert.deepEqual(
    requests.map((r) => r.path),
    [signIn, functions, query, signOut, signIn, functions, query, signOut],
  );
  const ids = new Set<string>();
  for (const [i, person] of people.entries()) {
    const [login, list, read, logout] = requests.slice(4 * i, 4 * i + 4);
    assert.ok(login && list && read && logout);
    assert.equal(login.auth, undefined);
    const { credentials: auth } = JSON.parse(login.body);
    assert.deepEqual(auth.site, { contentUrl: "east" });
    const [header, payload, signature] = auth.jwt.split(".");
    assert.equal(
      signature,
      createHmac("sha256", connection.secret)
        .update(header + "." + payload)
        .digest("base64url"),
    );
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
      kid: connection.secretId,
      iss: connection.clientId,
      alg: "HS256",
    });
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const { exp, jti, ...rest } = claims;
    const now = Date.now() / 1000;
    assert.ok(exp > now && exp <= now + 120);
    assert.ok(jti && !ids.has(jti));
    ids.add(jti);
    assert.deepEqual(rest, {
      iss: connection.clientId,
      aud: "tableau",
      sub: person.username,
      scp: ["tableau:viz_data_service:read"],
    });
    for (const request of [list, read, logout]) assert.equal(request.auth, "issued-" + i);
    const datasource = { datasourceLuid: connection.datasourceId };
    const options = { withNewSession: true, bypassMetadataCache: true };
    assert.deepEqual(JSON.parse(list.body), { datasource, options });
    const queryBody = JSON.parse(read.body);
    assert.deepEqual(queryBody.datasource, datasource);
    assert.deepEqual(queryBody.options, {
      ...options,
      returnFormat: "ARRAYS",
      disaggregate: true,
      rowLimit: 2,
    });
    assert.deepEqual(
      queryBody.query.fields.map((field: { calculation: string }) => field.calculation),
      [
        "USERNAME()",
        'ISMEMBEROF("USERS%2B")',
        'ISMEMBEROF("USERS%252B")',
        'ISMEMBEROF("R%26D%20%2F%20100%25")',
        'ISMEMBEROF("%C3%89quipe%20d%27%C3%A9t%C3%A9")',
        'ISMEMBEROF("Author%27s%20%22team%22")',
      ],
    );
  }
});

test("a Cloud sign-in and a second replica share the VDS decision only until it expires", async (t) => {
  const database = await freshDatabase();
  t.after(() => database.close());
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const policy = loadAdmissionPolicy(
    { ...env, TDAS_ADMISSION_POLICY: JSON.stringify({ sites: [rule] }) },
    {
      deployments: [{ ...cloud, podOrigin: tableau.origin }],
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: pair.siteContentUrl },
      firstOperator: {
        deploymentId: DEPLOYMENT,
        siteContentUrl: pair.siteContentUrl,
        username: "op@example.org",
      },
    },
    quiet,
  );
  let allowed = true;
  let queries = 0;
  const checkGroups = tableauMembership(
    policy.membership,
    async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === signIn)
        return Response.json({ credentials: credentials(member.userId, "session") });
      if (path === signOut) return new Response(null, { status: 204 });
      if (path === functions) return Response.json(["USERNAME", "ISMEMBEROF"]);
      if (path !== query) return new Response(null, { status: 404 });
      queries++;
      return Response.json({ data: [[member.username, allowed, false]] });
    },
    quiet,
  );
  const { db } = database;
  await activateAdmission(db, policy);
  const replica = async () => {
    const admission = new InstallationAdmission({
      db,
      policy,
      clock: systemClock,
      log: quiet,
      checkGroups,
    });
    const h = await identityHarness(db, tableau, { admission, site: pair.siteContentUrl });
    t.after(() => h.close());
    return h;
  };
  const first = await replica(),
    second = await replica();
  const { cookie } = await tableauSignIn(first, tableau, {
    siteId: site.siteId,
    siteContentUrl: pair.siteContentUrl,
    userId: member.userId,
    userName: member.username,
  });
  const { bearer } = await appSignIn(first, cookie);
  allowed = false;
  assert.equal((await second.identity.authenticate(bearer))?.identity.userId, member.userId);
  assert.equal(queries, 1);
  await db
    .updateTable("admission_decisions")
    .set({ expires_at: new Date(0) })
    .execute();
  await assert.rejects(second.identity.authenticate(bearer), {
    status: 403,
    code: "admission-denied",
  });
  await assert.rejects(first.identity.authenticate(bearer), {
    status: 403,
    code: "admission-denied",
  });
  assert.equal(queries, 2);
});

test("a partial, mismatched or failed VDS decision never grants access or discloses provider data", async () => {
  const token = "temporary-viewer-token";
  const issued = credentials(member.userId, token);
  const row = [member.username, true, false];
  const ready = ["USERNAME", "ISMEMBEROF"];
  const cases: {
    login?: unknown;
    capabilities?: unknown;
    result?: unknown;
    status?: number;
    signout?: number;
    disconnected?: boolean;
    expected: string[];
  }[] = [];
  for (const mismatch of [
    { ...issued, user: { id: nonmember.userId } },
    { ...issued, site: { ...issued.site, id: nonmember.userId } },
    { ...issued, site: { ...issued.site, contentUrl: "other" } },
    { token },
  ])
    cases.push({ login: { credentials: mismatch }, expected: [signIn, signOut] });
  for (const capabilities of [["USERNAME"], ["ISMEMBEROF"], {}, [{}]])
    cases.push({ capabilities, expected: [signIn, functions, signOut] });
  const full = [signIn, functions, query, signOut];
  for (const result of [
    { data: [row], error: { detail: token } },
    { data: [] },
    { data: [row, row] },
    ...[
      [nonmember.username, true, false],
      [member.username, true],
      [member.username, true, null],
      [member.username, true, "false"],
      [...row, false],
    ].map((value) => ({ data: [value] })),
  ])
    cases.push({ result, expected: full });
  cases.push(
    { status: 403, expected: full },
    { disconnected: true, expected: full },
    { signout: 500, expected: full },
  );
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  const settings = loadMembership(env, [cloud], [rule], log);
  for (const scenario of cases) {
    const paths: string[] = [];
    const check = tableauMembership(
      settings,
      async (input) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        if (path === signIn) return Response.json(scenario.login ?? { credentials: issued });
        if (path === signOut) return new Response(null, { status: scenario.signout ?? 204 });
        if (path === functions) return Response.json(scenario.capabilities ?? ready);
        if (scenario.disconnected) throw new Error("credential " + token);
        return Response.json(scenario.result ?? { data: [row] }, {
          status: scenario.status ?? 200,
        });
      },
      log,
    );
    await assert.rejects(check(account, rule.groups), (error) => {
      assert.ok(
        error instanceof ServiceError &&
          error.status === 503 &&
          error.code === "admission-unavailable",
      );
      assert.equal(error.cause, undefined);
      lines.push(JSON.stringify(error.toBody()));
      return true;
    });
    assert.deepEqual(paths, scenario.expected);
  }
  for (const secret of [
    token,
    member.username,
    nonmember.username,
    connection.secret,
    ...rule.groups,
  ])
    assert.equal(lines.join("").includes(secret), false);
});

test("activation requires a distinct known member and nonmember for every configured group site", async () => {
  let calls = 0;
  const check = async () => {
    calls++;
    return true;
  };
  await verifyMembership([], check, undefined);
  for (const value of [
    undefined,
    { sites: [] },
    { sites: [pair, pair] },
    { sites: [{ ...pair, member: nonmember }] },
    { sites: [{ ...pair, siteId: member.userId }] },
  ])
    await assert.rejects(verifyMembership([rule], check, value), {
      code: "invalid-admission-policy",
    });
  assert.equal(calls, 0);
  await assert.rejects(verifyMembership([rule], check, { sites: [pair] }), {
    code: "invalid-admission-policy",
  });
  assert.equal(calls, 2);
  await assert.rejects(
    verifyMembership([rule], async () => false, { sites: [pair] }),
    { code: "invalid-admission-policy" },
  );
});

test("group diagnostics retain query and cleanup failures with their own HTTP statuses", async (t) => {
  for (const [queryStatus, signoutStatus] of [
    [403, 503],
    [403, 204],
    [200, 503],
    [200, 204],
  ]) {
    const lines: string[] = [];
    const log = new Log((line) => lines.push(line));
    const paths: string[] = [];
    const token = "synthetic-delegated-session";
    const privateBody = "synthetic-private-response";
    const pod = await standIn((req, res) => {
      paths.push(req.url!);
      if (req.url === signIn)
        return json(res, 200, { credentials: credentials(member.userId, token) });
      if (req.url === functions) return json(res, 200, ["USERNAME", "ISMEMBEROF"]);
      if (req.url === query)
        return json(
          res,
          queryStatus!,
          queryStatus === 200
            ? { data: [[member.username, true, false]] }
            : { detail: privateBody },
        );
      return json(res, signoutStatus!, signoutStatus === 204 ? undefined : { detail: privateBody });
    });
    t.after(() => pod.close());
    const out = testOutbound();
    t.after(() => out.close());
    const settings = loadMembership(env, [{ ...cloud, podOrigin: pod.origin }], [rule], log);
    const check = tableauMembership(settings, out.fetcher(true), log);
    if (queryStatus === 200 && signoutStatus === 204)
      assert.equal(await check(account, rule.groups), true);
    else
      await assert.rejects(check(account, rule.groups), (error) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.status, 503);
        assert.deepEqual(error.toBody(), {
          error: { code: "admission-unavailable", message: "Service access could not be verified" },
        });
        return true;
      });
    const expected = [
      ...(queryStatus === 403 ? [{ stage: "query", status: 403 }] : []),
      ...(signoutStatus === 503 ? [{ stage: "sign-out", status: 503 }] : []),
    ].sort((a, b) => a.stage.localeCompare(b.stage));
    assert.deepEqual(
      lines
        .map((line) => {
          const { stage, status, deploymentId, siteId } = JSON.parse(line);
          assert.equal(deploymentId, site.deploymentId);
          assert.equal(siteId, site.siteId);
          return { stage, status };
        })
        .sort((a, b) => a.stage.localeCompare(b.stage)),
      expected,
    );
    assert.deepEqual(paths, [signIn, functions, query, signOut]);
    for (const privateValue of [
      member.username,
      member.userId,
      connection.secret,
      token,
      privateBody,
      ...rule.groups,
    ])
      assert.equal(lines.join("").includes(privateValue), false);
  }
});
