import assert from "node:assert/strict";
import { errorMonitor } from "node:events";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { ServiceError } from "../src/platform/errors.ts";
import { HostError } from "../src/storage/host.ts";
import { workspaceNames } from "../src/storage/login-requests.ts";
import { storagePool } from "../src/storage/postgres.ts";
import { Registry, type StorageAuthorization } from "../src/storage/registry.ts";
import { readDirectly, sendDirectly, storageHostHarness } from "./support/storage-host.ts";

async function configured(t: TestContext) {
  const fixture = await storageHostHarness(t);
  const { actor, operator, registry, pool } = fixture;
  const request = (key = "purchase", restartGeneration?: number) =>
    registry.create(
      actor,
      { label: "Purchasing", creationKey: key, restartGeneration },
      async () => actor,
    );
  const status = () => registry.automation!.status(pool);
  const control = async (id: string, action: "rotate" | "cancel" | "retry") =>
    registry.hostAction(
      operator,
      id,
      action,
      (await status()).operations.find((op) => op.id === id).revision,
      async () => operator,
    );
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  const begin = async () => {
    await fixture.worker().runOnce();
    const pending = await request();
    assert.ok("request" in pending);
    return pending.request.id;
  };
  return { ...fixture, request, begin, status, control };
}

test("An interrupted control connection during inventory rejects the tick and the same worker recovers", async (t) => {
  const { pool, hostDb, host, worker, status, request } = await configured(t);
  const active = worker();
  let client: pg.PoolClient | undefined;
  pool.once("acquire", (acquired: pg.PoolClient) => {
    client = acquired;
  });
  const inventory = host.readInventory.bind(host);
  host.readInventory = async () => {
    assert.ok(client);
    const interrupted = new Promise<void>((resolve) => client!.once(errorMonitor, () => resolve()));
    const { rows } = await hostDb.query<{ stopped: boolean }>(
      "select pg_terminate_backend(pid) as stopped from pg_stat_activity where usename='storage_owner' and state='idle in transaction'",
    );
    assert.deepEqual(rows, [{ stopped: true }]);
    await interrupted;
    return inventory();
  };
  await assert.rejects(active.runOnce());
  assert.equal((await status()).ready, false);
  assert.deepEqual(host.mutations, []);
  host.readInventory = inventory;
  const nextProbe = Date.now() + 30001;
  const clock = t.mock.method(Date, "now", () => nextProbe);
  try {
    await active.runOnce();
  } finally {
    clock.mock.restore();
  }
  assert.equal((await status()).ready, true);
  const pending = await request();
  assert.ok("request" in pending);
  assert.deepEqual(await request(), pending);
});

test("Host capacity is reserved atomically and a stale or failed probe only blocks new requests", async (t) => {
  const { host, worker, request, pool, status, logs } = await configured(t);
  await assert.rejects(request(), { status: 503 });
  const inventory = host.readInventory.bind(host);
  const external = Array.from({ length: 113 }, (_, i) => `external-${i}`);
  host.readInventory = async () => [...external, ...(await inventory())];
  const active = worker();
  await active.runOnce();
  const competing = await Promise.allSettled([request("one"), request("two")]);
  assert.equal(competing.filter((r) => r.status === "fulfilled").length, 1);
  const failed = competing.find((r) => r.status === "rejected");
  assert.equal(failed?.reason.status, 503);
  const key = competing[0]?.status === "fulfilled" ? "one" : "two";
  assert.equal((await status()).capacity.availableWorkspaces, 0);
  external.push("out-of-band");
  await active.runOnce();
  assert.equal((await status()).operations[0].reason, "capacity-unavailable");
  assert.equal(host.mutations.length, 0);
  external.pop();
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await worker().runOnce();
  await worker().runOnce();
  const view = await status();
  assert.equal(view.capacity.used, 115);
  assert.equal(view.capacity.reserved, 2);
  await pool.query(
    "update storage_control.host_status set heartbeat_at=clock_timestamp()-interval '2 minutes'",
  );
  assert.equal((await status()).ready, false);
  await assert.rejects(request("third"), { status: 503 });
  assert.ok("request" in (await request(key)));
  host.readInventory = async () => {
    throw Error("synthetic-private-token");
  };
  await worker().runOnce();
  assert.equal((await status()).ready, false);
  assert.equal(host.mutations.length, 2);
  assert.ok("request" in (await request(key)));
  assert.doesNotMatch(JSON.stringify([logs, await status()]), /synthetic-private-token/);
});

test("A delayed create failure preserves a newer successful host verification", async (t) => {
  const { begin, worker, host, status, request } = await configured(t);
  const active = worker();
  await active.runOnce();
  await begin();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inventory = host.readInventory.bind(host);
  let reads = 0;
  host.readInventory = async () => {
    if (++reads !== 1) return inventory();
    entered.resolve();
    await release.promise;
    throw new HostError("unavailable");
  };
  const delayed = active.runOnce();
  await entered.promise;
  await worker().runOnce();
  release.resolve();
  await delayed;
  assert.equal((await status()).operations[0].reason, "host-unavailable");
  assert.equal((await status()).ready, true);
  assert.ok("request" in (await request("second")));
  assert.deepEqual(host.mutations, []);
});

test("An inventory failure after a workspace lock wait withdraws the earlier concurrent probe", async (t) => {
  const { begin, worker, host, status, request, pool } = await configured(t);
  const active = worker();
  await active.runOnce();
  const id = await begin();
  const inventory = host.readInventory.bind(host);
  let fail = false;
  host.readInventory = async () => {
    if (fail) throw new HostError("unavailable");
    return inventory();
  };
  const lock = await pool.connect();
  let delayed: Promise<void> | undefined;
  try {
    await lock.query("begin");
    await lock.query("select pg_advisory_xact_lock(storage_control.workspace_lock_key($1))", [id]);
    delayed = active.runOnce();
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await pool.query<{ waiting: boolean }>(
        "select exists(select from pg_locks where locktype='advisory' and not granted) as waiting",
      );
      if (rows[0]!.waiting) break;
      assert.ok(Date.now() < deadline, "The worker did not wait for the workspace lock");
      await delay(10);
    }
    await worker().runOnce();
    assert.equal((await status()).ready, true);
    fail = true;
  } finally {
    await lock.query("rollback");
    lock.release();
    await delayed;
  }
  assert.equal((await status()).operations[0].reason, "host-unavailable");
  assert.equal((await status()).ready, false);
  await assert.rejects(request("second"), { status: 503, code: "storage-host-unavailable" });
  assert.ok("request" in (await request()));
  assert.deepEqual(host.mutations, []);
});

test("shutdown during host preflight releases the unsent operation for immediate retry", async (t) => {
  const { begin, worker, host, pool, finish } = await configured(t);
  await begin();
  const w = worker();
  const inventory = host.readInventory.bind(host);
  let reads = 0;
  host.readInventory = async () => {
    if (++reads === 2) await w.stop();
    return inventory();
  };
  await w.runOnce();
  assert.equal(reads, 2);
  assert.deepEqual(host.mutations, []);
  assert.deepEqual(
    (await pool.query("select lease, intent, state, attempts from storage_control.host_operations"))
      .rows,
    [{ lease: null, intent: null, state: "waiting", attempts: 0 }],
  );
  await finish();
  assert.equal(host.credentials.size, 3);
});

test("shutdown skips the remaining login inspections", async (t) => {
  const { begin, worker, host } = await configured(t);
  const id = await begin();
  for (let i = 0; i < 3; i++) await worker().runOnce();
  const w = worker();
  const names: string[] = [];
  host.inspect = async (name) => {
    names.push(name);
    await w.stop();
    return host.credentials.get(name);
  };
  await w.runOnce();
  assert.deepEqual(names, [workspaceNames(id).model]);
});

test("shutdown after leasing preserves an earlier uncertain intent for reconciliation", async (t) => {
  const { begin, worker, host, pool, registry, status } = await configured(t);
  await begin();
  await pool.query(
    `update storage_control.host_operations set intent='{"action":"create","role":"model"}'`,
  );
  const w = worker();
  const canCreate = registry.canCreate.bind(registry);
  registry.canCreate = async (...args) => {
    await w.stop();
    return canCreate(...args);
  };
  const inspect = t.mock.method(host, "inspect");
  await w.runOnce();
  assert.equal(inspect.mock.callCount(), 0);
  const pending = (await status()).operations[0];
  assert.equal(pending.pendingRole, "model");
  assert.equal(pending.state, "waiting");
  await worker().runOnce();
  assert.equal(inspect.mock.callCount(), 1);
  assert.equal((await status()).operations[0].state, "blocked");
  assert.deepEqual(host.mutations, []);
});

test("Role creation stops if the grant expires or the lease is lost during preflight", async (t) => {
  const { begin, worker, host, pool, status } = await configured(t);
  const active = worker();
  await active.runOnce();
  await begin();
  const inventory = host.readInventory.bind(host);
  const change = async (column: "lease_until" | "expires_at") => {
    host.readInventory = async () => {
      await pool.query(
        `update storage_control.host_operations set ${column}=clock_timestamp()-interval '1 second'`,
      );
      return inventory();
    };
    await active.runOnce();
    const operation = (await status()).operations[0];
    assert.equal(operation.pendingRole, null);
    assert.deepEqual(host.mutations, []);
    return operation;
  };
  assert.equal((await change("lease_until")).operation, "create");
  assert.equal((await change("expires_at")).disposition, "expired");
  await worker().runOnce();
  assert.equal((await status()).operations[0].operation, "closed");
});

test("Owner admission follows inventory and login proof, and never gates cleanup", async (t) => {
  const { begin, worker, host, request, status, registry, finish, pool } = await configured(t);
  let allowed = true;
  const active = worker(async (owner, _site, action) => {
    if (!allowed) throw new ServiceError(403, "admission-denied", "Refused");
    return action(owner);
  });
  await active.runOnce();
  await begin();
  // A decision expiring while the worker arms must not leave an ambiguous intent.
  await worker(async (owner, _site, action) => action(owner, new Date(0))).runOnce();
  const paused = (await status()).operations[0];
  assert.equal(paused.reason, "admission-unavailable");
  assert.equal(paused.pendingRole, null);
  assert.deepEqual(host.mutations, []);
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  const inventory = host.readInventory.bind(host);
  host.readInventory = async () => {
    allowed = false;
    return inventory();
  };
  await active.runOnce();
  assert.deepEqual(host.mutations, []);
  assert.equal((await status()).operations[0].disposition, "canceled");
  host.readInventory = inventory;
  await finish();
  allowed = true;
  await request("next");
  for (let i = 0; i < 3; i++) await active.runOnce();
  assert.equal(host.credentials.size, 3);
  await worker(async (owner, _site, action) => action(owner, new Date(0))).runOnce();
  const restricted = (await status()).operations.find((op) => op.operation === "create");
  assert.equal(restricted?.state, "retrying");
  assert.equal(restricted.reason, "admission-unavailable");
  assert.ok("request" in (await request("next")));
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  const verify = registry.verifyLogins.bind(registry);
  registry.verifyLogins = async (...args) => {
    const credentials = await verify(...args);
    allowed = false;
    return credentials;
  };
  await active.runOnce();
  assert.equal(
    (await status()).operations.find((op) => op.operation !== "closed")?.disposition,
    "canceled",
  );
  for (let i = 0; i < 4; i++) await active.runOnce();
  assert.equal(host.credentials.size, 0);
});

test("Storage enrollment rechecks the requester, defers outages, and cleans partial credentials after revocation", async (t) => {
  const { worker, host, actor, begin, status, request, finish, pool } = await configured(t);
  const id = await begin();
  const names = workspaceNames(id);
  await Promise.all([worker().runOnce(), worker().runOnce()]);
  assert.equal(host.mutations.filter((call) => call === `create:${names.model}`).length, 1);
  assert.ok(host.mutations.length <= 2);
  const count = host.mutations.length;
  const refusal =
    (code: number): StorageAuthorization =>
    async (creator, site) => {
      assert.equal(creator, actor.identityId);
      assert.equal(site, actor.trustedSiteId);
      throw new ServiceError(
        code,
        code === 403 ? "admission-denied" : "admission-unavailable",
        "Refused",
      );
    };
  await worker(refusal(503)).runOnce();
  const paused = (await status()).operations[0];
  assert.equal(paused.state, "retrying");
  assert.equal(paused.reason, "admission-unavailable");
  assert.equal(host.mutations.length, count);
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await worker(refusal(403)).runOnce();
  assert.equal((await status()).operations[0].operation, "cleanup");
  await assert.rejects(request(), { code: "storage-request-canceled" });
  await finish();
  assert.equal(host.credentials.size, 0);
  assert.equal((await status()).operations[0].operation, "closed");
  await assert.rejects(request(), { code: "storage-request-canceled" });
  assert.ok("request" in (await request("purchase", (await status()).operations[0].generation)));
  await finish();
  assert.equal((await status()).operations[0].state, "ready");
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await worker(refusal(403)).runOnce();
  await finish();
  assert.equal(host.credentials.size, 0);
  assert.equal((await pool.query("select from storage_control.workspaces")).rowCount, 0);
});

test("readmission schedules cleanup of a revoked blocked enrollment before reporting restart", async (t) => {
  const { begin, request, finish, worker, host, pool, status, actor, url, tls, sealer, binding } =
    await configured(t);
  const id = await begin();
  await finish();
  const name = workspaceNames(id).model;
  await host.rotate(name, host.credentials.get(name)!.id);
  await assert.rejects(request(), { code: "storage-conflict" });
  const before = (await status()).operations[0];
  assert.equal(before.state, "blocked");
  const {
    rows: [record],
  } = await pool.query("select ownership,intent from storage_control.host_operations where id=$1", [
    id,
  ]);
  assert.equal(Object.keys(record.ownership).length, 3);
  assert.equal(record.intent, null);

  // A fresh admission delegation cannot revive the original creation grant.
  const authorize: StorageAuthorization = async (_creator, _site, action) =>
    action(actor.sessionId);
  const readmitted = new Registry(pool, url, sealer, {
    tls,
    provisioning: "supplied",
    automation: binding,
    authorize,
  });
  const create = (restartGeneration?: number) =>
    readmitted.create(
      actor,
      { label: "Purchasing", creationKey: "purchase", restartGeneration },
      async () => actor,
    );
  let restart: number | undefined;
  await assert.rejects(create(), (error: unknown) => {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.code, "storage-request-canceled");
    restart = error.restartGeneration;
    return true;
  });
  const canceled = (await status()).operations[0];
  assert.equal(canceled.operation, "cleanup");
  assert.equal(canceled.state, "waiting");
  assert.equal(canceled.generation, before.generation + 1);
  assert.equal(restart, canceled.generation);
  await finish();
  assert.equal(host.credentials.size, 0);
  assert.equal((await status()).operations[0].operation, "closed");
  const restarted = await create(restart);
  assert.ok("request" in restarted);
  assert.equal(restarted.request.id, id);
  for (let i = 0; i < 4; i++) await worker(authorize).runOnce();
  const workspace = await create();
  assert.ok("id" in workspace);
  assert.equal(workspace.id, id);
});

test("A lost create response cannot confer ownership or release its reserved slot", async (t) => {
  const { begin, worker, host, control, request, status, finish, logs, pool } = await configured(t);
  const id = await begin();
  const create = host.create.bind(host);
  const name = workspaceNames(id).model;
  host.create = async (target, dispatch, check) => {
    await create(target, dispatch, check);
    throw new HostError("unknown");
  };
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "blocked");
  await assert.rejects(request(), { status: 409 });
  await assert.rejects(control(id, "retry"), { status: 409 });
  await control(id, "cancel");
  await finish();
  const existing = host.credentials.get(name)!;
  assert.equal(host.mutations.length, 1);
  assert.equal((await status()).capacity.reserved, 2);
  assert.equal((await pool.query("select from storage_control.workspaces")).rowCount, 0);
  assert.ok(!JSON.stringify([logs, await status()]).includes(existing.password));
  await host.destroy(name, existing.id);
  await control(id, "retry");
  await worker().runOnce();
  assert.equal((await status()).operations[0].operation, "closed");
  await request("purchase", (await status()).operations[0].generation);
  host.create = create;
  await finish();
  const result = await request();
  assert.ok("id" in result);
  assert.equal(result.id, id);

  // Losing the core transaction after a successful host call cannot disarm its committed intent.
  const second = await request("other");
  assert.ok("request" in second);
  await worker(async (owner, _site, run) => {
    await run(owner);
    throw new ServiceError(503, "admission-unavailable", "Core connection lost after dispatch");
  }).runOnce();
  const pending = (await status()).operations.find(
    (operation) => operation.id === second.request.id,
  );
  assert.equal(pending.state, "blocked");
  assert.equal(pending.pendingRole, "model");
  assert.equal(pending.reason, "outcome-unknown");
});

test("A reclaimed lease never replays an unconfirmed create, and expiry closes a ready grant", async (t) => {
  const { begin, worker, pool, host, status, control, finish, request } = await configured(t);
  const id = await begin();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayed = worker(async (owner, _site, run) => {
    entered.resolve();
    await release.promise;
    return run(owner);
  }).runOnce();
  await entered.promise;
  await pool.query(
    "update storage_control.host_operations set lease_until=clock_timestamp()-interval '1 second'",
  );
  release.resolve();
  await delayed;
  assert.equal(host.mutations.length, 0);
  await worker().runOnce();
  assert.equal(host.mutations.length, 1);
  // Crash after committing a role intent, before the result reaches Storage.
  await pool.query(`update storage_control.host_operations set lease=gen_random_uuid(),
    lease_until=clock_timestamp()-interval '1 second',intent='{"action":"create","role":"reader"}'`);
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "blocked");
  assert.equal(host.mutations.length, 1);
  await control(id, "retry");
  await finish();
  assert.equal(host.credentials.size, 3);
  await pool.query(
    "update storage_control.host_operations set expires_at=clock_timestamp()-interval '1 second'",
  );
  const restartGeneration = (await status()).operations[0].generation + 1;
  const expired = { code: "storage-request-expired", restartGeneration };
  await assert.rejects(request(), expired);
  await worker().runOnce();
  await assert.rejects(request("purchase", restartGeneration), expired);
  await finish();
  assert.equal(host.credentials.size, 0);
  await assert.rejects(request(), expired);
  assert.ok("request" in (await request("purchase", restartGeneration)));
});

test("Managed rotation drains sessions and keeps workspace data and ownership until an operator purges", async (t) => {
  const {
    actor,
    operator,
    begin,
    host,
    worker,
    request,
    registry,
    pool,
    status,
    control,
    finish,
    tls,
  } = await configured(t);
  const id = await begin();
  await finish();
  const workspace = await request();
  assert.ok("id" in workspace);
  const oldLogin = registry.roleUrl(workspace, "model");
  const oldPool = storagePool(oldLogin, tls, 1);
  t.after(() => oldPool.end());
  const {
    rows: [{ pid }],
  } = await oldPool.query("select pg_backend_pid() as pid");
  await oldPool.query(`create table ${workspace.namespace}.stuff(id int)`);
  await control(id, "rotate");
  assert.equal(
    (await oldPool.query("select storage_control.enter_workspace() as allowed")).rows[0].allowed,
    false,
  );
  await assert.rejects(
    registry.operate(operator, id, { state: "retired" }, async () => {}),
    { status: 409 },
  );
  const rotate = host.rotate.bind(host);
  host.rotate = async () => {
    throw new HostError("unavailable");
  };
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "retrying");
  host.rotate = async (name, oid, dispatch, check) => {
    await rotate(name, oid, dispatch, check);
    throw new HostError("unknown");
  };
  await control(id, "retry");
  await worker().runOnce();
  assert.equal((await status()).operations[0].reason, "outcome-unknown");
  host.rotate = rotate;
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await finish();
  assert.equal(host.mutations.filter((c) => c.startsWith("rotate:")).length, 3);
  assert.equal((await status()).operations[0].step, "rotated");
  const changed = await registry.find(actor, id);
  assert.equal(changed.credential_version, workspace.credential_version + 1);
  assert.equal(changed.owner_id, workspace.owner_id);
  assert.equal((await pool.query("select from pg_stat_activity where pid=$1", [pid])).rowCount, 0);
  await assert.rejects(oldPool.query("select 1"), { code: "28P01" });
  const current = storagePool(registry.roleUrl(changed, "model"), tls, 1);
  await current.query(`insert into ${workspace.namespace}.stuff values(1)`);
  await current.end();
  await registry.operate(operator, id, { state: "retired" }, async () => {});
  await worker().runOnce();
  assert.equal(host.credentials.size, 3);
  await registry.purge(operator, id, async () => operator);
  assert.equal(
    (await pool.query("select from storage_control.workspaces where purged_at is not null"))
      .rowCount,
    1,
  );
  const destroy = host.destroy.bind(host);
  host.destroy = async (name, oid, dispatch, check) => {
    await destroy(name, oid, dispatch, check);
    throw new HostError("unknown");
  };
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "retrying");
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  host.destroy = destroy;
  await finish();
  assert.equal((await status()).operations[0].operation, "closed");
  assert.equal(host.credentials.size, 0);
  assert.equal(
    (await pool.query("select from storage_control.workspaces where purged_at is not null"))
      .rowCount,
    1,
  );
  assert.equal(host.mutations.filter((c) => c.startsWith("destroy:")).length, 3);
});

test("Cleanup stops when an owned login name now belongs to a different role", async (t) => {
  const { begin, worker, control, host, status, registry, operator, actor } = await configured(t);
  const id = await begin();
  await worker().runOnce();
  const name = workspaceNames(id).model;
  const original = host.credentials.get(name)!;
  await host.destroy(name, original.id);
  const other = await host.create(name, sendDirectly, readDirectly);
  assert.notEqual(original.id, other.id);
  await registry.setCreatorSite(operator, actor.trustedSiteId, false);
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "blocked");
  await control(id, "retry");
  await worker().runOnce();
  assert.equal(host.credentials.get(name)?.id, other.id);
});

test("Interrupted login proofs retry enrollment, activation and rotation without replaying host changes", async (t) => {
  const { begin, worker, request, status, host, pool, control, registry, actor, tls } =
    await configured(t);
  const id = await begin();
  const name = workspaceNames(id).editor;
  // Fail one new TLS connection for the final role, including during the retired-password check.
  const connect = pg.Client.prototype.connect;
  let failPassword: string | undefined;
  t.mock.method(
    pg.Client.prototype,
    "connect",
    function (this: pg.Client, done: (error: Error) => void) {
      if (this.user === name && failPassword && this.password === failPassword) {
        failPassword = undefined;
        queueMicrotask(() =>
          done(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })),
        );
        return;
      }
      connect.call(this, done);
    },
  );
  const mutate = async () => {
    for (let i = 0; i < 3; i++) await worker().runOnce();
    return host.credentials.get(name)!.password;
  };
  const pause = async (password: string) => {
    failPassword = password;
    await worker().runOnce();
    assert.equal(failPassword, undefined);
    const row = (await status()).operations[0];
    assert.equal(row.state, "retrying");
    assert.equal(row.reason, "login-unavailable");
    const { rows } = await pool.query(
      "select due_at - observed_at between interval '4 seconds' and interval '301 seconds' as delayed from storage_control.host_operations",
    );
    assert.equal(rows[0].delayed, true);
    await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  };
  const prior = await mutate();
  await pause(prior);
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "ready");
  failPassword = prior;
  await assert.rejects(request(), { status: 503 });
  assert.deepEqual(await registry.list(actor), []);
  const workspace = await request();
  assert.ok("id" in workspace);
  const old = storagePool(registry.roleUrl(workspace, "model"), tls, 1);
  t.after(() => old.end());
  await old.query("select 1");
  await control(id, "rotate");
  await pause(await mutate());
  await pause(prior);
  assert.equal(
    (await old.query("select storage_control.enter_workspace() as allowed")).rows[0].allowed,
    false,
  );
  await worker().runOnce();
  assert.equal((await status()).operations[0].step, "rotated");
  await assert.rejects(old.query("select 1"), { code: "28P01" });
  const current = storagePool(registry.roleUrl(await registry.find(actor, id), "model"), tls, 1);
  t.after(() => current.end());
  assert.equal(
    (await current.query("select storage_control.enter_workspace() as allowed")).rows[0].allowed,
    true,
  );
  assert.equal(host.mutations.length, 6);
});

test("Rejected ready credentials block activation until the worker verifies the same owned identities", async (t) => {
  const { begin, request, status, host, pool, control, worker, finish } = await configured(t);
  const id = await begin();
  const name = workspaceNames(id).model;
  await finish();
  const original = host.credentials.get(name)!;
  await host.rotate(name, original.id);
  await assert.rejects(request(), { status: 409 });
  const blocked = (await status()).operations[0];
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.reason, "verification-failed");
  const { rows } = await pool.query(
    "select detail from storage_control.audit where action='workspace.host.pause' and target=$1",
    [id],
  );
  assert.equal(rows[0].detail.reason, blocked.reason);
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await worker().runOnce();
  await assert.rejects(request(), { status: 409 });
  await control(id, "retry");
  await worker().runOnce();
  assert.equal((await status()).operations[0].state, "ready");
  assert.equal(host.mutations.length, 4);
  const result = await request();
  assert.ok("id" in result && result.id === id);

  const next = await request("second");
  assert.ok("request" in next);
  await finish();
  const other = next.request.id;
  const editor = workspaceNames(other).editor;
  await host.destroy(editor, host.credentials.get(editor)!.id);
  const replacement = await host.create(editor, sendDirectly, readDirectly);
  await assert.rejects(request("second"), { status: 409 });
  assert.equal(
    (await status()).operations.find((op) => op.id === other).reason,
    "ownership-conflict",
  );
  await control(other, "retry");
  await worker().runOnce();
  await assert.rejects(request("second"), { status: 409 });
  assert.equal(host.credentials.get(editor)?.id, replacement.id);
});

test("A replaced role discovered at publication rolls back the schema but records the refusal", async (t) => {
  const { begin, registry, request, finish, status, pool, host } = await configured(t);
  const id = await begin();
  await finish();
  const { editor, namespace } = workspaceNames(id);
  const verify = registry.verifyLogins.bind(registry);
  t.mock.method(registry, "verifyLogins", async (...args: Parameters<typeof verify>) => {
    const sealed = await verify(...args);
    await host.destroy(editor, host.credentials.get(editor)!.id);
    await host.create(editor, sendDirectly, readDirectly);
    return sealed;
  });
  await assert.rejects(request(), { status: 409 });
  assert.equal((await status()).operations[0].reason, "ownership-conflict");
  assert.equal(
    (await pool.query("select to_regnamespace($1) as schema", [namespace])).rows[0].schema,
    null,
  );
  assert.equal(
    (await pool.query("select from storage_control.audit where action='workspace.create'"))
      .rowCount,
    0,
  );
});
