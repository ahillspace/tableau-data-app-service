import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import { Downloads } from "../src/files/downloads.ts";
import { LocalStore } from "../src/files/local.ts";
import { Files } from "../src/files/service.ts";
import { BEARER_HEADER, caller } from "../src/http/auth.ts";
import { SIGN_IN_COOKIE } from "../src/http/cookies.ts";
import { identityRoutes } from "../src/http/routes/identity.ts";
import type { Services } from "../src/http/services.ts";
import {
  activateAdmission,
  InstallationAdmission,
  loadAdmissionPolicy,
} from "../src/identity/admission.ts";
import type { IdentityService } from "../src/identity/sessions.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { type Workspace, workspaceNotFound } from "../src/storage/registry.ts";
import { freshDatabase, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

const person = (name: string) => ({
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: name,
  userName: `${name}@example.com`,
});
const tab = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
const bearer = (token: string) => ({ [BEARER_HEADER]: `Bearer ${token}` });

async function restrictedDownloads(t: TestContext) {
  const { db, close } = await freshDatabase();
  t.after(close);
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const previous = await identityHarness(db, tableau);
  t.after(previous.close);
  const denied = await tableauSignIn(previous, tableau, person("former"));
  const deniedApp = await appSignIn(previous, denied.cookie);
  const existing = await tableauSignIn(previous, tableau, person("colleague"));
  const root = await mkdtemp(join(tmpdir(), "tdas-files-admission-"));
  const store = new LocalStore({ root });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const id = "ab000000-0000-4000-8000-000000000001";
  const workspace = { id, state: "active", access: "read" } as Workspace;
  const object = `/v1/storage/workspaces/${id}/files/buckets/assets/objects?path=report.csv`;
  const key = `${id}/files/buckets/assets/report.csv`;
  await store.createBucket(id, "assets");
  await store.putObject({ key, body: Buffer.from("report") });
  const downloads = new Downloads(new Sealer(testKeys()), SERVICE_ORIGIN, "files-local-download");
  const url = new URL(downloads.sign(key, 600));
  const link = url.pathname + url.search;
  const mount = (identity: IdentityService) => {
    const app = Fastify();
    t.after(() => app.close());
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ServiceError) return reply.code(error.status).send(error.toBody());
      return reply.code(500).send({ error: "unexpected" });
    });
    identityRoutes(app, { identity, publicOrigin: SERVICE_ORIGIN } as Services);
    new Files(
      {
        find: async (principal) => {
          if (principal.identity.userId !== "reader") throw workspaceNotFound();
          return workspace;
        },
        list: async () => [],
        state: async (workspaceId) => (workspaceId === id ? workspace.state : undefined),
      },
      store,
      downloads,
      identity,
    ).routes(app, {
      requireCaller: (request) => caller(identity, request),
      requireOperator: async () => assert.fail("Downloads never need operator authority"),
    });
    return app;
  };
  const stale = mount(previous.identity);
  assert.equal((await stale.inject(link)).body, "report");
  const log = new Log(() => {});
  const policy = loadAdmissionPolicy(
    {
      TDAS_ADMISSION_POLICY: JSON.stringify({
        sites: [
          {
            deploymentId: DEPLOYMENT,
            siteId: "site-a",
            usernames: ["reader@example.com", "colleague@example.com", "op@example.com"],
          },
        ],
      }),
    },
    {
      deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
      firstOperator: {
        deploymentId: DEPLOYMENT,
        siteContentUrl: "alpha",
        username: "op@example.com",
      },
    },
    log,
  );
  await activateAdmission(db, policy);
  const admission = new InstallationAdmission({ db, policy, log, clock: previous.clock });
  const h = await identityHarness(db, tableau, { admission });
  t.after(h.close);
  return {
    app: mount(h.identity),
    store,
    stale,
    h,
    tableau,
    workspace,
    link,
    object,
    denied,
    deniedApp,
    existing,
  };
}

test("restricted links require an admitted viewer and grant just the signed object, including older links", async (t) => {
  const { app, stale, h, tableau, workspace, link, object, deniedApp } =
    await restrictedDownloads(t);
  assert.equal((await stale.inject(link)).statusCode, 503);
  const anonymous = await app.inject(link);
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error.code, "sign-in-required");
  assert.equal(anonymous.headers.location, undefined);
  const blocked = await app.inject({ url: link, headers: bearer(deniedApp.bearer) });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.json().error.code, "admission-denied");
  const operator = await tableauSignIn(h, tableau, person("op"));
  const admin = await operatorSignIn(h, operator.cookie);
  const wrongSession = await app.inject({ url: link, headers: bearer(admin.bearer) });
  assert.equal(wrongSession.statusCode, 403);
  assert.equal(wrongSession.json().error.code, "app-session-required");
  for (const name of ["reader", "colleague"]) {
    const { cookie } = await tableauSignIn(h, tableau, person(name));
    const headers = bearer((await appSignIn(h, cookie)).bearer);
    assert.equal(
      (await app.inject({ url: object, headers })).statusCode,
      name === "reader" ? 200 : 404,
    );
    const download = await app.inject({ url: link, headers });
    assert.equal(download.body, "report");
    assert.equal((await app.inject({ url: link + "x", headers })).statusCode, 403);
    workspace.state = "suspended";
    assert.equal((await app.inject({ url: link, headers })).statusCode, 409);
    workspace.state = "active";
  }
});

test("a top-level link resumes only through its browser's one-use Tableau sign-in", async (t) => {
  const { app, h, tableau, link, denied, existing } = await restrictedDownloads(t);
  const navigate = (url: string, cookie = "") => app.inject({ url, headers: { ...tab, cookie } });
  const entry = link + "&return=https%3A%2F%2Fother.example%2F";
  const challenge = await navigate(entry, `${SIGN_IN_COOKIE}=${denied.cookie}`);
  assert.equal(challenge.statusCode, 302);
  const deniedBinding = challenge.cookies[0];
  assert.ok(deniedBinding);
  const refused = await navigate(
    `/tableau/callback?${tableau.authorize(String(challenge.headers.location), person("former"))}`,
    `${deniedBinding.name}=${deniedBinding.value}`,
  );
  assert.equal(refused.statusCode, 403);
  assert.match(refused.body, /admission-denied/);
  assert.equal(refused.headers.location, undefined);
  const otherBrowser = await navigate(entry);
  assert.equal(otherBrowser.statusCode, 302);
  const wrong = tableau.authorize(String(otherBrowser.headers.location), person("colleague"));
  assert.equal((await navigate(`/tableau/callback?${wrong}`)).statusCode, 400);

  const pods = t.mock.method(h.identity, "deploymentIds", () => [DEPLOYMENT, "another-cloud"]);
  // A listed user with a pre-policy cookie still needs a fresh sign-in to bind the name.
  const previousCookie = `${SIGN_IN_COOKIE}=${existing.cookie}`;
  const choose = await navigate(entry, previousCookie);
  assert.equal(choose.statusCode, 200);
  assert.match(choose.body, /Choose a Tableau Cloud pod/);
  const choice = choose.body.match(/<a href="([^"]+)">/)?.[1]?.replaceAll("&amp;", "&");
  assert.equal(choice, `${link}&deployment=${DEPLOYMENT}`);
  const start = await navigate(choice, previousCookie);
  pods.mock.restore();
  assert.equal(start.statusCode, 302);
  assert.equal(start.headers["referrer-policy"], "no-referrer");
  const authorization = new URL(String(start.headers.location));
  assert.equal(authorization.origin, tableau.origin);
  assert.ok(!authorization.href.includes(link.split("token=")[1] as string));
  const callback = `/tableau/callback?${tableau.authorize(authorization, person("colleague"))}`;
  const binding = start.cookies[0];
  assert.ok(binding);
  const browser = `${binding.name}=${binding.value}`;
  const signedIn = await navigate(callback, browser);
  assert.equal(signedIn.statusCode, 303);
  assert.equal(signedIn.headers.location, link);
  assert.equal((await navigate(callback, browser)).statusCode, 400);
  const session = signedIn.cookies.find((cookie) => cookie.name === SIGN_IN_COOKIE);
  assert.ok(session);
  const cookie = `${session.name}=${session.value}`;
  const page = await navigate(link, cookie);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /report\.csv/);
  assert.equal((await navigate(`${link}&download=1`, cookie)).body, "report");
  assert.equal((await app.inject({ url: link, headers: { cookie } })).statusCode, 401);
  await h.identity.revokeSessions("host", {
    deploymentId: DEPLOYMENT,
    siteId: "site-a",
    userId: "colleague",
  });
  const revoked = await navigate(`${link}&download=1`, cookie);
  assert.equal(revoked.statusCode, 302);
  assert.equal(new URL(String(revoked.headers.location)).origin, tableau.origin);
});

test("a link that expires during browser admission cannot start a download", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { app, h, tableau, link, store } = await restrictedDownloads(t);
  const { cookie } = await tableauSignIn(h, tableau, person("colleague"));
  const read = h.identity.readSignInSession.bind(h.identity);
  const admission = t.mock.method(
    h.identity,
    "readSignInSession",
    async (value: string | undefined) => {
      const session = await read(value);
      assert.ok(session);
      now += 600_000;
      return session;
    },
  );
  const fetch = t.mock.method(store, "getObject");
  const response = await app.inject({
    url: link + "&download=1",
    headers: { ...tab, cookie: `${SIGN_IN_COOKIE}=${cookie}` },
  });
  assert.equal(admission.mock.callCount(), 1);
  assert.equal(response.statusCode, 403);
  assert.match(response.body, /files-download-invalid/);
  assert.equal(fetch.mock.callCount(), 0);
});
