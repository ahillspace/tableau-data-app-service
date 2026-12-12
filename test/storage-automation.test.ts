import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import { caller, operator } from "../src/http/auth.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Automation } from "../src/storage/automation.ts";
import { HostError } from "../src/storage/host.ts";
import { assertStorageReady, installStorage } from "../src/storage/install.ts";
import { workspaceNames } from "../src/storage/login-requests.ts";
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
import { readDirectly, sendDirectly, storageHostHarness } from "./support/storage-host.ts";
import { TableauStandIn } from "./support/tableau.ts";

// Exercise the public guide's body with the operation ID and revision reviewed by the caller.
async function guideLoginCommand(id: string, revision: number): Promise<Record<string, unknown>> {
  const guide = await readFile(new URL("../docs/storage.md", import.meta.url), "utf8");
  const example = /`(\{[^`\n]*"confirm"\s*:\s*"<id>"[^`\n]*\})`/.exec(guide)?.[1];
  assert.ok(example, "The guide includes a login command JSON example");
  const body = JSON.parse(example.replace("<id>", id)) as Record<string, unknown>;
  assert.ok(
    typeof body.revision === "number" && Number.isSafeInteger(body.revision) && body.revision > 0,
    "The guide includes a valid positive integer revision",
  );
  return { ...body, revision };
}

async function automationApi(t: TestContext, deadline?: () => Date) {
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
  const { bearer: op, principal: operatorPrincipal } = await operatorSignIn(auth, admin.cookie);
  const { bearer: colleague } = await appSignIn(auth, admin.cookie);
  const { bearer: author, principal } = await appSignIn(
    auth,
    (await signIn("builder@example.com")).cookie,
  );
  let admitted = true;
  const authorize: StorageAuthorization = async (creator, site, action) => {
    assert.equal(creator, principal.identityId);
    assert.equal(site, principal.trustedSiteId);
    if (!admitted) throw new ServiceError(503, "admission-unavailable", "Access unavailable");
    return action(creator, deadline?.());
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
  const status = async () => (await api("GET", ADMIN, op)).automation.operations[0];
  return {
    api,
    replica,
    op,
    author,
    request,
    host,
    worker,
    finish,
    status,
    id,
    pool,
    colleague,
    creatorSite,
    operatorId: operatorPrincipal.identityId,
    setAdmission: (allowed: boolean) => {
      admitted = allowed;
    },
  };
}

test("disabling site creation attributes cancellations and cleanup to the operator", async (t) => {
  const { api, op, author, request, worker, host, finish, pool, id, creatorSite, operatorId } =
    await automationApi(t);
  await worker().runOnce();
  assert.equal(host.credentials.size, 1);
  const { request: second } = await api(
    "POST",
    WORKSPACES,
    author,
    { ...request, creationKey: "other" },
    202,
  );
  const ids = [id, second.id];
  await api("PUT", creatorSite, op, { enabled: false });
  await finish();
  assert.equal(host.credentials.size, 0);
  assert.equal(host.mutations.length, 2);
  const { rows } = await pool.query<{ actor_id: string; action: string; target: string }>(
    "select actor_id,action,target from storage_control.audit where target=any($1::uuid[])",
    [ids],
  );
  for (const target of ids) {
    const reserved = rows.find(
      (row) => row.target === target && row.action === "workspace.host.reserve",
    );
    assert.ok(reserved);
    assert.notEqual(reserved.actor_id, operatorId);
    for (const action of ["workspace.host.canceled", "workspace.host.cleaned"]) {
      const event = rows.find((row) => row.target === target && row.action === action);
      assert.ok(event);
      assert.equal(event.actor_id, operatorId, action);
    }
  }
  const cleanup = rows.find(
    (row) => row.target === id && row.action === "workspace.host.cleanup-model",
  );
  assert.ok(cleanup);
  assert.equal(cleanup.actor_id, operatorId);
});

test("a delayed restart or cancellation cannot change a later creation", async (t) => {
  const { api, replica, op, author, request, host, finish, status, id } = await automationApi(t);
  const cancel = `${ADMIN}/workspaces/${id}/logins/cancel`;
  await api("POST", WORKSPACES, author, { ...request, restart: true }, 400);
  await api(
    "POST",
    WORKSPACES,
    author,
    { ...request, creationKey: "other", restartGeneration: 2 },
    409,
  );
  const first = await guideLoginCommand(id, (await status()).revision);
  await api("POST", cancel, op, first, 202);
  await finish();
  const { error } = await api("POST", WORKSPACES, author, request, 409);
  assert.equal(error.code, "storage-request-canceled");
  const restart = { ...request, restartGeneration: error.restartGeneration };
  await api("POST", WORKSPACES, author, restart, 202);
  assert.equal((await replica("POST", WORKSPACES, author, restart, 202)).request.id, id);
  await replica("POST", cancel, op, first, 409);
  await finish();
  assert.equal(host.credentials.size, 3);
  await api("POST", cancel, op, { confirm: id, revision: (await status()).revision }, 202);
  await finish();
  const closed = await status();
  const count = host.mutations.length;
  const later = await replica("POST", WORKSPACES, author, restart, 409);
  assert.equal(later.error.restartGeneration, closed.generation);
  assert.notEqual(later.error.restartGeneration, error.restartGeneration);
  await finish();
  assert.deepEqual(await status(), closed);
  assert.equal(host.mutations.length, count);
  assert.equal(host.credentials.size, 0);
});

test("a delayed retry cannot clear a later unresolved role in the same generation", async (t) => {
  const { api, replica, op, host, worker, status, id } = await automationApi(t);
  const names = workspaceNames(id);
  const create = host.create.bind(host);
  const calls: string[] = [];
  host.create = async (target, dispatch, check) => {
    assert.ok(dispatch);
    return create(
      target,
      (inventory, send) =>
        dispatch(inventory, async () => {
          calls.push(target);
          if (calls.length !== 2) throw new HostError("unknown");
          return send();
        }),
      check,
    );
  };
  const retry = `${ADMIN}/workspaces/${id}/logins/retry`;
  await worker().runOnce();
  const model = await status();
  assert.equal(model.pendingRole, "model");
  assert.equal(await host.inspect(names.model), undefined);
  const body = await guideLoginCommand(id, model.revision);
  await api("POST", retry, op, { confirm: id }, 400);
  await api("POST", retry, op, body, 202);
  await worker().runOnce();
  await worker().runOnce();
  const reader = await status();
  assert.equal(reader.generation, model.generation);
  assert.notEqual(reader.revision, model.revision);
  assert.equal(reader.pendingAction, "create");
  assert.equal(reader.pendingRole, "reader");
  assert.equal(reader.state, "blocked");
  await replica("POST", retry, op, body, 409);
  await worker().runOnce();
  assert.deepEqual(await status(), reader);
  assert.deepEqual(calls, [names.model, names.model, names.reader]);
});

test("a verified viewer activates only prepared, private Storage and the host maintains the resulting workspace", async (t) => {
  const {
    api,
    replica,
    op,
    author,
    request,
    host,
    finish,
    status,
    id,
    pool,
    colleague,
    setAdmission,
  } = await automationApi(t);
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
  // A temporary inability to verify access pauses activation without canceling the grant.
  setAdmission(false);
  await replica("POST", WORKSPACES, author, request, 503);
  assert.deepEqual((await api("GET", WORKSPACES, author)).workspaces, []);
  const namespace = `w_${id.replaceAll("-", "")}`;
  assert.equal(
    (await pool.query("select to_regnamespace($1) as name", [namespace])).rows[0].name,
    null,
  );
  setAdmission(true);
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

  const rotation = await guideLoginCommand(id, (await status()).revision);
  await api("POST", rotate, author, rotation, 403);
  await api("POST", rotate, op, { ...rotation, confirm: randomUUID() }, 400);
  await api("POST", rotate, op, rotation, 202);
  await replica("POST", `${workspace}/query`, author, { sql: "select 1" }, 409);
  await replica("PATCH", manage, op, { state: "retired" }, 409);
  await finish();
  assert.equal((await status()).step, "rotated");
  await replica("POST", rotate, op, rotation, 409);
  assert.deepEqual((await replica("POST", graphql, author, read)).data.allNotes.nodes, [
    { body: "recorded" },
  ]);
  await api("PATCH", manage, op, { state: "retired" });
  await api("POST", rotate, op, { confirm: id, revision: (await status()).revision }, 409);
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
    model: (await host.create(logins.model, sendDirectly, readDirectly)).password,
    reader: (await host.create(logins.reader, sendDirectly, readDirectly)).password,
    editor: (await host.create(logins.editor, sendDirectly, readDirectly)).password,
  };
  await registry.setLogins(operator, id, passwords, async () => operator);
  const created = await registry.create(actor, input, async () => actor);
  assert.ok("id" in created);
  assert.equal(created.id, id);
  assert.equal(created.owner_id, actor.identityId);
  await assert.rejects(
    registry.hostAction(operator, id, "rotate", 1, async () => operator),
    { status: 409 },
  );
  assert.deepEqual((await registry.automation!.status(pool)).operations, []);
});

test("group admission expiring during activation rolls back publication and permits a fresh retry", async (t) => {
  const lifetime = 5 * 60_000;
  const { api, author, request, finish, pool, id, status } = await automationApi(
    t,
    () => new Date(Date.now() + lifetime),
  );
  await finish();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const activate = Automation.prototype.activate;
  t.mock.method(
    Automation.prototype,
    "activate",
    async function (this: Automation, ...args: Parameters<typeof activate>) {
      const result = await activate.apply(this, args);
      t.mock.timers.tick(lifetime);
      return result;
    },
    { times: 1 },
  );
  const expired = await api("POST", WORKSPACES, author, request, 503);
  assert.equal(expired.error.code, "admission-unavailable");
  assert.equal((await status()).state, "ready");
  assert.deepEqual((await api("GET", WORKSPACES, author)).workspaces, []);
  const { namespace } = workspaceNames(id);
  assert.equal(
    (await pool.query("select to_regnamespace($1) as schema", [namespace])).rows[0].schema,
    null,
  );
  assert.equal(
    (await pool.query("select from storage_control.audit where action='workspace.create'"))
      .rowCount,
    0,
  );
  assert.equal((await api("POST", WORKSPACES, author, request)).workspace.id, id);
});

test("activation needs a fresh viewer and the same verified login generation", async (t) => {
  const { registry, actor, operator, worker, host, finish, pool } = await storageHostHarness(t);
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
  const status = async () => (await registry.automation!.status(pool)).operations[0];
  await registry.hostAction(
    operator,
    id,
    "cancel",
    (await status()).revision,
    async () => operator,
  );
  await finish();
  assert.equal(host.credentials.size, 0);
  await assert.rejects(create(), { code: "storage-request-canceled" });
  const again = await registry.create(
    actor,
    { ...input, restartGeneration: (await status()).generation },
    async () => actor,
  );
  assert.ok("request" in again);
  assert.equal(again.request.id, id);
});
