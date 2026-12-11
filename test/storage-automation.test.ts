import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import { caller, operator } from "../src/http/auth.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { assertStorageReady, installStorage } from "../src/storage/install.ts";
import { Registry, type StorageAuthorization } from "../src/storage/registry.ts";
import { ADMIN, storageDeployment, WORKSPACES } from "../src/storage/service.ts";
import { freshDatabase } from "./support/db.ts";
import {
  appSignIn,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { storageHostHarness } from "./support/storage-host.ts";
import { TableauStandIn } from "./support/tableau.ts";

test("a verified viewer activates only prepared, private Storage and the host maintains the resulting workspace", async (t) => {
  const { pool, url, tls, sealer, host, binding, worker, finish } = await storageHostHarness(t);
  const core = await freshDatabase();
  t.after(core.close);
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const auth = await identityHarness(core.db, tableau);
  t.after(auth.close);
  const signIn = (userName: string) =>
    tableauSignIn(auth, tableau, {
      userName,
      userId: userName,
      siteContentUrl: "alpha",
      siteId: "site-a",
    });
  const admin = await signIn("op@example.com");
  const { bearer: op } = await operatorSignIn(auth, admin.cookie);
  const { bearer: colleague } = await appSignIn(auth, admin.cookie);
  const { bearer: author, principal } = await appSignIn(
    auth,
    (await signIn("builder@example.com")).cookie,
  );
  let admitted = true;
  const authorize: StorageAuthorization = async (creator, site, action) => {
    assert.equal(creator, principal.identityId);
    assert.equal(site, principal.trustedSiteId);
    if (!admitted) throw new ServiceError(403, "admission-denied", "Access denied");
    return action();
  };
  const mount = async () => {
    const deployment = storageDeployment(
      {
        url,
        tls,
        connections: 3,
        provisioning: "supplied",
        automation: { ...binding, token: "worker-only" },
      },
      core.db,
      sealer,
      authorize,
    );
    const service = await deployment.open!({
      requireCaller: (request) => caller(auth.identity, request),
      requireOperator: (request) =>
        operator(auth.identity, request, { publicOrigin: SERVICE_ORIGIN, consoleEnabled: false }),
    });
    const api = Fastify();
    await service.routes(api);
    api.setErrorHandler((error, _request, reply) => {
      if (error instanceof ServiceError) return reply.status(error.status).send(error.toBody());
      throw error;
    });
    t.after(async () => {
      await api.close();
      await service.close?.();
    });
    return async (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      path: string,
      bearer: string,
      payload?: Record<string, unknown>,
      expected = 200,
    ) => {
      const response = await api.inject({
        method,
        url: path,
        headers: { "tableau-service-authorization": `Bearer ${bearer}` },
        ...(payload === undefined ? {} : { payload }),
      });
      assert.equal(response.statusCode, expected, response.body.slice(0, 800));
      assert.ok(!response.body.includes("worker-only"));
      for (const { password } of host.credentials.values())
        assert.ok(!response.body.includes(password));
      if (expected === 202 && path === WORKSPACES)
        assert.equal(
          response.headers["retry-after"],
          String(response.json().request.retryAfterSeconds),
        );
      return response.json();
    };
  };
  const api = await mount();
  const replica = await mount();
  const request = {
    creationKey: "purchasing",
    label: "Purchasing",
    attribution: { appId: "orders" },
  };
  const creatorSite = `${ADMIN}/sites/${principal.trustedSiteId}`;
  await api("POST", WORKSPACES, author, request, 403);
  await api("PUT", creatorSite, op, { enabled: true });
  await api("POST", WORKSPACES, author, request, 503);
  const before = await api("GET", ADMIN, op);
  assert.equal(before.roleProvisioning, "supplied");
  assert.equal(before.automation.ready, false);
  assert.equal(before.automation.addonId, binding.addonId);
  assert.deepEqual(before.automation.operations, []);

  await worker().runOnce();
  const { request: pending } = await api("POST", WORKSPACES, author, request, 202);
  assert.equal(pending.state, "waiting");
  assert.ok(Date.parse(pending.observedAt));
  assert.equal((await replica("POST", WORKSPACES, author, request, 202)).request.id, pending.id);
  await api("POST", WORKSPACES, author, { ...request, attribution: { appId: "other" } }, 409);
  await api("POST", WORKSPACES, author, { ...request, addonId: randomUUID() }, 400);
  const id = pending.id;
  const workspace = `${WORKSPACES}/${id}`;
  const manage = `${ADMIN}/workspaces/${id}`;
  const rotate = `${manage}/logins/rotate`;
  await api("GET", workspace, author, undefined, 404);
  await api("GET", `${manage}/logins`, op, undefined, 409);
  await api(
    "PUT",
    `${manage}/logins`,
    op,
    { passwords: { model: "m", reader: "r", editor: "e" } },
    409,
  );
  await finish();
  assert.equal(host.credentials.size, 3);
  assert.equal((await api("GET", ADMIN, op)).automation.operations[0].state, "ready");
  // Neither the worker nor an authenticated caller who lost admission can publish this grant.
  admitted = false;
  await replica("POST", WORKSPACES, author, request, 403);
  assert.deepEqual((await api("GET", WORKSPACES, author)).workspaces, []);
  const namespace = `w_${id.replaceAll("-", "")}`;
  assert.equal(
    (await pool.query("select to_regnamespace($1) as name", [namespace])).rows[0].name,
    null,
  );
  admitted = true;
  const activations = await Promise.all(
    [api, replica].map((call) => call("POST", WORKSPACES, author, request)),
  );
  for (const { workspace } of activations) {
    assert.equal(workspace.id, id);
    assert.equal(workspace.access, "owner");
    assert.equal(workspace.siteAccess, null);
    assert.deepEqual(workspace.grants, []);
  }
  assert.equal(
    (await pool.query("select from storage_control.audit where action='workspace.create'"))
      .rowCount,
    1,
  );
  await replica("GET", workspace, colleague, undefined, 404);
  await replica("GET", `${manage}/logins`, op, undefined, 409);
  await api(
    "PUT",
    `${manage}/logins`,
    op,
    { passwords: { model: "m", reader: "r", editor: "e" } },
    409,
  );
  await api("POST", `${workspace}/migrations`, author, {
    id: "001",
    predecessor: 0,
    sql: "create table note (id int primary key, body text not null)",
  });
  const graphql = `${workspace}/graphql`;
  const write = await api("POST", graphql, author, {
    query: 'mutation { createNote(input:{note:{rowId:1, body:"recorded"}}) { note {body} } }',
  });
  assert.equal(write.data.createNote.note.body, "recorded");
  const read = { query: "{ allNotes { nodes { body } } }" };
  assert.deepEqual((await replica("POST", graphql, author, read)).data.allNotes.nodes, [
    { body: "recorded" },
  ]);

  await api("POST", rotate, author, { confirm: id }, 403);
  await api("POST", rotate, op, { confirm: randomUUID() }, 400);
  await api("POST", rotate, op, { confirm: id }, 202);
  await replica("POST", `${workspace}/query`, author, { sql: "select 1" }, 409);
  await replica("PATCH", manage, op, { state: "retired" }, 409);
  await finish();
  assert.equal((await api("GET", ADMIN, op)).automation.operations[0].step, "rotated");
  assert.deepEqual((await replica("POST", graphql, author, read)).data.allNotes.nodes, [
    { body: "recorded" },
  ]);
  await api("PATCH", manage, op, { state: "retired" });
  await api("POST", rotate, op, { confirm: id }, 409);
  const purge = () => api("DELETE", manage, op, { confirm: id });
  const removed = (await purge()).workspace;
  assert.equal(removed.cleanupPending, true);
  assert.equal(removed.loginsToRemove, undefined);
  assert.equal(host.credentials.size, 3);
  assert.equal((await purge()).workspace.cleanupPending, true);
  await finish();
  const replay = (await purge()).workspace;
  assert.equal(replay.purgedAt, removed.purgedAt);
  assert.equal(replay.cleanupPending, false);
  assert.equal(host.credentials.size, 0);
});

test("automation can correct an unused host binding and then pins the first reservation", async (t) => {
  const { pool, url, tls, sealer, worker, registry, actor, operator, binding } =
    await storageHostHarness(t);
  const other = { ...binding, addonId: randomUUID() };
  await worker().runOnce();
  await installStorage(pool, "supplied", undefined, other);
  await assertStorageReady(pool, "supplied", other);
  await assert.rejects(assertStorageReady(pool, "supplied", binding), /host binding/);
  await assert.rejects(assertStorageReady(pool, "supplied"), /host binding/);
  await installStorage(pool, "supplied", undefined, binding);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  const create = () =>
    registry.create(actor, { creationKey: "key", label: "New" }, async () => actor);
  await assert.rejects(create(), { code: "storage-host-unavailable" });
  await worker().runOnce();
  const result = await create();
  assert.ok("request" in result);
  await assert.rejects(installStorage(pool, "supplied", undefined, other), /Cannot change/);
  await installStorage(pool, "supplied", undefined, binding);
  const manual = new Registry(pool, url, sealer, { tls, provisioning: "supplied" });
  await assert.rejects(manual.setCreatorSite(operator, actor.trustedSiteId, false), /host binding/);
  await assert.rejects(
    manual.setLogins(
      operator,
      result.request.id,
      { model: "m", reader: "r", editor: "e" },
      async () => operator,
    ),
    /host binding/,
  );
  assert.deepEqual(await create(), result);
});

test("opting in preserves an outstanding manual request without adopting its credentials", async (t) => {
  const { pool, url, tls, sealer, binding, actor, operator, host, registry } =
    await storageHostHarness(t, false);
  const manual = new Registry(pool, url, sealer, { tls, provisioning: "supplied" });
  await manual.setCreatorSite(operator, actor.trustedSiteId, true);
  const input = { creationKey: "manual", label: "Pending" };
  const original = await manual.create(actor, input, async () => actor);
  assert.ok("request" in original);
  assert.equal(original.request.state, "awaiting-logins");
  const id = original.request.id;
  const { logins } = await manual.loginInfo(id);
  await installStorage(pool, "supplied", undefined, binding);
  assert.deepEqual(await registry.create(actor, input, async () => actor), original);
  const passwords = {
    model: (await host.create(logins.model)).password,
    reader: (await host.create(logins.reader)).password,
    editor: (await host.create(logins.editor)).password,
  };
  await registry.setLogins(operator, id, passwords, async () => operator);
  const created = await registry.create(actor, input, async () => actor);
  assert.ok("id" in created);
  assert.equal(created.id, id);
  assert.equal(created.owner_id, actor.identityId);
  await assert.rejects(
    registry.hostAction(operator, id, "rotate", async () => operator),
    { status: 409 },
  );
  assert.deepEqual((await registry.automation!.status(pool)).operations, []);
});

test("activation needs a fresh viewer and the same verified login generation", async (t) => {
  const { registry, actor, operator, worker, host, finish } = await storageHostHarness(t);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await worker().runOnce();
  const input = { creationKey: "regeneration", label: "Accounts" };
  const create = () => registry.create(actor, input, async () => actor);
  const pending = await create();
  assert.ok("request" in pending);
  const id = pending.request.id;
  await finish();
  await assert.rejects(
    registry.create(actor, input, async () => {
      throw new ServiceError(401, "expired-session", "Sign in again");
    }),
    { status: 401 },
  );
  await assert.rejects(
    registry.create(actor, input, async () => operator),
    { status: 404 },
  );
  assert.deepEqual(await registry.list(actor), []);
  const name = `w_${id.replaceAll("-", "")}_model`;
  await host.rotate(name, host.credentials.get(name)!.id);
  await assert.rejects(create(), { status: 409, code: "storage-conflict" });
  assert.deepEqual(await registry.list(actor), []);
  await registry.hostAction(operator, id, "cancel", async () => operator);
  await finish();
  assert.equal(host.credentials.size, 0);
  await assert.rejects(create(), { code: "storage-request-canceled" });
  const again = await registry.create(actor, { ...input, restart: true }, async () => actor);
  assert.ok("request" in again);
  assert.equal(again.request.id, id);
});
