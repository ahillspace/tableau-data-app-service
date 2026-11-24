import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Authentication, DefinitionWrite } from "../src/contracts/operator.ts";
import { deferred, IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

const siteId = "12345678-1234-4321-8123-123456789abc";
const userId = "abababab-1234-4321-8123-0123456789ab";
const siteContentUrl = "Reporting";
const base = "/api/3.30/sites/" + siteId;
const signin = "/api/3.30/auth/signin",
  signout = "/api/3.30/auth/signout";
const auth = {
  method: "tableau_pat",
  siteId,
  siteContentUrl,
  apiVersion: "3.30",
  sessionCacheSeconds: 120,
} as const satisfies Authentication;
const credential = {
  kind: "tableau-pat",
  name: "synthetic-reporting-name",
  secret: "synthetic-personal-access-secret",
} as const;
const token = (n: number) => "synthetic|provider-session|" + n;
const wire = (n: number) => ({
  credentials: {
    token: token(n),
    site: { id: siteId, contentUrl: siteContentUrl },
    user: { id: userId },
    estimatedTimeToExpiration: "0:00:01",
  },
});
async function fixture(t: TestContext) {
  const p = await new IntakeProvider().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const definition = (id: string, overrides: Partial<DefinitionWrite> = {}) =>
    h.definition(id, {
      authentication: auth,
      apiHosts: [p.origin + base],
      credentialPlacement: { kind: "header", name: "X-Tableau-Auth" },
      ...overrides,
    });
  const login = (n: number) => {
    p.expect(
      signin,
      (r) => {
        assert.equal(r.method, "POST");
        assert.equal(r.headers.accept, "application/json");
        assert.equal(r.headers["content-type"], "application/json");
        assert.equal(r.headers["x-tableau-auth"], undefined);
        assert.deepEqual(JSON.parse(r.body.toString()), {
          credentials: {
            personalAccessTokenName: credential.name,
            personalAccessTokenSecret: credential.secret,
            site: { contentUrl: siteContentUrl },
          },
        });
      },
      { json: wire(n) },
    );
  };
  return { p, h, definition, login };
}

test("Tableau shares a site-verified session across replicas, discards its own rejected lease and never replays a native POST", {
  timeout: 30000,
}, async (t) => {
  const { p, h, definition, login } = await fixture(t);
  const other = await h.replica();
  const d = await h.create(definition("tableau-report", { credential }));
  assert.equal(d.setup.state, "ready");
  assert.equal(p.count(signin), 0);
  login(1);
  const expectProject = (n: number) =>
    p.expect(base + "/projects", (r) => {
      assert.equal(r.headers["x-tableau-auth"], token(n));
      assert.equal(r.headers.authorization, undefined);
    });
  expectProject(1);
  expectProject(1);
  assert.deepEqual(
    (await Promise.all([h.native(d.id, "/projects"), other.native(d.id, "/projects")])).map(
      (r) => r.status,
    ),
    [200, 200],
  );
  assert.equal(p.count(signin), 1);
  const connection = await h.db
    .selectFrom("connections")
    .selectAll()
    .where("definition_id", "=", d.id)
    .executeTakeFirstOrThrow();
  assert.equal(connection.account, userId);
  assert.equal(connection.credential_expires_at, null);
  assert.ok(connection.sealed);
  const entered = deferred(),
    release = deferred();
  t.after(release.resolve);
  p.expect(
    base + "/pending",
    (r) => {
      assert.equal(r.headers["x-tableau-auth"], token(1));
      entered.resolve();
    },
    { status: 401, wait: release.promise },
  );
  const late = other.native(d.id, "/pending");
  await entered.promise;
  p.expect(
    base + "/change",
    (r) => {
      assert.equal(r.method, "POST");
      assert.equal(r.headers["x-tableau-auth"], token(1));
      assert.deepEqual(JSON.parse(r.body.toString()), { count: 1 });
    },
    { status: 401, json: { reason: "expired" } },
  );
  const rejected = await h.request("/v1/native/" + d.id + "/change", {
    bearer: h.app.bearer,
    method: "POST",
    json: { count: 1 },
  });
  assert.equal(rejected.status, 401);
  assert.deepEqual(await rejected.json(), { reason: "expired" });
  assert.equal(p.count(base + "/change"), 1);
  login(2);
  expectProject(2);
  assert.equal((await h.native(d.id, "/projects")).status, 200);
  release.resolve();
  assert.equal((await late).status, 401);
  expectProject(2);
  assert.equal((await other.native(d.id, "/projects")).status, 200);
  h.identity.clock.offsetMs += 121000;
  login(3);
  expectProject(3);
  assert.equal((await other.native(d.id, "/projects")).status, 200);
  p.expect(
    signout,
    (r) => {
      assert.equal(r.method, "POST");
      assert.equal(r.headers["x-tableau-auth"], token(3));
      assert.equal(r.body.length, 0);
    },
    { status: 204 },
  );
  assert.equal(
    (await h.request(`/v1/admin/connections/${connection.id}`, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await other.native(d.id, "/projects")).status, 403);
  p.assertComplete();
  await h.assertSafe(
    [credential.name, credential.secret, ...[1, 2, 3].map(token)],
    [JSON.stringify(connection.sealed), JSON.stringify(d)],
  );
});

test("Tableau refuses mismatched routing, token placement, owner credentials and unverified session identities", async (t) => {
  const { p, h, definition } = await fixture(t);
  for (const override of [
    { apiHosts: [p.origin] },
    { apiHosts: [p.origin + base, p.originFor("other.test") + base] },
    { apiHosts: ["https://*.example.test" + base] },
    { apiHosts: [p.origin + base.replace("3.30", "3.29")] },
    { credentialPlacement: { kind: "bearer" } },
    { credentialPlacement: { kind: "header", name: "X-Tableau-Auth", prefix: "Bearer " } },
    { scopes: ["tableau:views:read"] },
    { authentication: { ...auth, sessionCacheSeconds: 0 } },
    { credential: { kind: "token", value: credential.secret } },
  ] satisfies Partial<DefinitionWrite>[]) {
    const result = await h.request("/v1/admin/definitions", {
      method: "POST",
      json: definition("bad", override),
    });
    assert.equal(result.status, 400, await result.clone().text());
  }
  const d = await h.create(definition("viewer", { ownership: "personal" }));
  assert.equal((await h.native(d.id, "/projects")).status, 403);
  const saved = await h.request("/v1/definitions/viewer/credential", {
    method: "PUT",
    bearer: h.app.bearer,
    json: { credential },
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.ok((await saved.json()).definition.setup.credential);
  for (const mutate of [
    (w: ReturnType<typeof wire>) => {
      w.credentials.site.id = userId;
    },
    (w: ReturnType<typeof wire>) => {
      w.credentials.site.contentUrl = "another";
    },
    (w: ReturnType<typeof wire>) => {
      w.credentials.user.id = "invalid";
    },
  ]) {
    const result = wire(4);
    mutate(result);
    p.expect(signin, () => {}, { json: result });
    p.expect(signout, (r) => assert.equal(r.headers["x-tableau-auth"], token(4)), { status: 204 });
    const refused = await h.native(d.id, "/projects");
    assert.equal(refused.status, 502);
    const error = (await refused.json()).error;
    assert.equal(error.code, "tableau-session-unverified");
    assert.equal(error.upstream, "not-sent");
  }
  p.assertComplete();
  assert.equal(p.count(base + "/projects"), 0);
});

test("Tableau sign-in distinguishes a rejected PAT from interrupted or unconfirmed exchange; failed sign-out retains local disconnect", async (t) => {
  const { p, h, definition, login } = await fixture(t);
  for (const [name, reply, code] of [
    ["lost", { drop: true }, "exchange-uncertain"],
    ["busy", { status: 429, json: { detail: credential.secret } }, "exchange-failed"],
    ["refused", { status: 401, json: { error: { code: "401009" } } }, "exchange-failed"],
    [
      "invalid",
      { status: 401, json: { error: { code: "401001", detail: credential.secret } } },
      "needs-authorization",
    ],
  ] as const) {
    await h.create(definition(name, { credential }));
    p.expect(signin, () => {}, reply);
    const response = await h.native(name, "/projects");
    assert.equal(response.status, code === "needs-authorization" ? 403 : 502);
    const text = await response.text();
    assert.equal(JSON.parse(text).error.code, code);
    assert.equal(JSON.parse(text).error.upstream, "not-sent");
    await h.assertSafe([credential.secret], [text]);
    if (code === "needs-authorization")
      assert.equal((await h.native(name, "/projects")).status, 403);
  }
  await h.create(definition("cleanup", { credential }));
  login(5);
  p.expect(base + "/projects", () => {});
  assert.equal((await h.native("cleanup", "/projects")).status, 200);
  const row = await h.db
    .selectFrom("connections")
    .select("id")
    .where("definition_id", "=", "cleanup")
    .executeTakeFirstOrThrow();
  p.expect(signout, (r) => assert.equal(r.headers["x-tableau-auth"], token(5)), {
    status: 503,
    json: { echo: credential.secret },
  });
  assert.equal(
    (await h.request("/v1/admin/connections/" + row.id, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await h.native("cleanup", "/projects")).status, 403);
  assert.match(await (await h.request("/v1/admin/audit")).text(), /connection\.revoke-failed/);
  p.assertComplete();
});
