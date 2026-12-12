import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { inspect } from "node:util";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { Outbound } from "../src/platform/outbound.ts";
import { HerokuStorageHost } from "../src/storage/heroku.ts";
import { HostError } from "../src/storage/host.ts";
import { StorageProvisioner } from "../src/storage/provisioner.ts";
import { loopback, standIn, testCa } from "./support/https.ts";
import { readDirectly, sendDirectly, storageHostHarness } from "./support/storage-host.ts";

const role = "w_cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd_reader";

function fails(kind: HostError["kind"]) {
  return (error: unknown) => {
    assert.ok(error instanceof HostError);
    assert.equal(error.kind, kind);
    assert.doesNotMatch(inspect(error), /sensitive|postgres(?:ql)?:\/\//);
    return true;
  };
}

// An actual subprocess exercises argv, environment isolation, exit status and the
// classic CLI's non-TTY text format. Only this test host can mutate database roles.
async function fixture(t: TestContext) {
  const harness = await storageHostHarness(t);
  const { binding, url, pool, host } = harness;
  const config = { ...binding, token: "sensitive-fixture-token" };
  const addon = {
    id: binding.addonId,
    app: { id: binding.appId, name: "fixture-tdas" },
    plan: { name: "heroku-postgresql:standard-0" },
    state: "provisioned",
  };
  const state = {
    status: 200,
    owner: new URL(url),
    extraRows: "",
    beforeInventory: async () => {},
    beforeTarget: async () => {},
    beforeOwner: async () => {},
    loseResponse: false,
    calls: 0,
    creates: 0,
  };
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, `https://api.heroku.com/addons/${binding.addonId}`);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${config.token}`);
    assert.equal(headers.get("accept"), "application/vnd.heroku+json; version=3");
    await state.beforeTarget();
    return Response.json(state.status === 200 ? addon : { message: config.token }, {
      status: state.status,
    });
  };

  async function command(args: string[]) {
    state.calls++;
    const [cmd, database, ...flags] = args;
    if (cmd === "pg:credentials:create") state.creates++;
    assert.equal(database, binding.addonId);
    assert.deepEqual(flags.splice(-2), ["--app", addon.app.name]);
    if (cmd === "pg:credentials") {
      await state.beforeInventory();
      assert.deepEqual(flags, []);
      const rows = [...host.credentials.keys()].map((key) => ` ${key}  active \n         \n`);
      return (
        " Credential                                 State  \n" +
        "---------------------------------------------------\n" +
        " default                                    active \n" +
        " └─ as STORAGE_DATABASE                             \n                 \n" +
        rows.join("") +
        state.extraRows +
        "\n"
      );
    }
    const [option, name, ...rest] = flags;
    assert.equal(option, "--name");
    assert.ok(name);
    assert.ok(name === "default" || /^w_[0-9a-f]{32}_(?:model|reader|editor)$/.test(name));
    const current = host.credentials.get(name);
    if (cmd === "pg:credentials:url") {
      assert.deepEqual(rest, []);
      if (name === "default") await state.beforeOwner();
      const db = new URL(state.owner);
      db.protocol = "postgres:";
      if (name !== "default") {
        assert.ok(current);
        db.username = name;
        db.password = current.password;
      }
      return `Connection information for ${name} credential.\nConnection info string:\n  "sensitive"\nConnection URL:\n  ${db.href}\n\n`;
    }
    assert.match(name, /^w_[0-9a-f]{32}_(?:model|reader|editor)$/);
    if (cmd === "pg:credentials:create") {
      assert.deepEqual(rest, []);
      await host.create(name, sendDirectly, readDirectly);
    } else {
      assert.ok(current);
      if (cmd === "pg:credentials:rotate") {
        assert.deepEqual(rest, ["--force", "--confirm", addon.app.name]);
        await host.rotate(name, current.id);
      } else {
        assert.equal(cmd, "pg:credentials:destroy");
        assert.deepEqual(rest, ["--confirm", addon.app.name]);
        await host.destroy(name, current.id);
      }
    }
    if (state.loseResponse) throw new Error("lost response");
    return "";
  }

  const server = createServer(async (request, response) => {
    try {
      response.end(await command((await json(request)) as string[]));
    } catch {
      response.writeHead(500).end(`${state.owner.href} ${config.token}`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const dir = await mkdtemp(join(tmpdir(), "tdas-fixture-heroku-"));
  const path = process.env.PATH;
  t.after(async () => {
    server.close();
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    join(dir, "heroku"),
    `#!${process.execPath}
const env = process.env;
if (env.HOME !== process.cwd() || env.DISABLE_TELEMETRY !== "true" ||
    env.HEROKU_API_KEY !== "sensitive-fixture-token" || env.DATABASE_URL ||
    env.HEROKU_API_URL || env.NODE_OPTIONS) process.exit(2);
fetch("http://127.0.0.1:${address.port}/", {method: "POST", body: JSON.stringify(process.argv.slice(2))})
  .then(async response => {
    process.exitCode = response.ok ? 0 : 1;
    (response.ok ? process.stdout : process.stderr).write(await response.text());
  });
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${dir}:${path}`;
  const adapter = new HerokuStorageHost(config, url, pool, fetcher);
  return { ...harness, adapter, state, addon, config };
}

test("Heroku preflight can pause a reserved create or expire it before launching the command", async (t) => {
  const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
    await fixture(t);
  const worker = new StorageProvisioner({
    ...binding,
    pool,
    registry,
    host: adapter,
    authorization,
    log: new Log(() => {}),
  });
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await worker.runOnce();
  const result = await registry.create(
    actor,
    { label: "Purchases", creationKey: "purchase" },
    async () => actor,
  );
  assert.ok("request" in result);
  state.extraRows = Array.from({ length: 118 }, (_, i) => `other_${i} active\n`).join("");
  await worker.runOnce();
  const paused = await registry.automation!.status(pool);
  assert.equal(paused.capacity.used, 119);
  assert.equal(paused.operations[0].reason, "capacity-unavailable");
  assert.equal(paused.operations[0].pendingRole, null);
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  state.extraRows = "";
  state.beforeInventory = async () => {
    await pool.query("update storage_control.host_operations set expires_at=clock_timestamp()");
  };
  await worker.runOnce();
  const expired = (await registry.automation!.status(pool)).operations[0];
  assert.equal(expired.disposition, "expired");
  assert.equal(expired.pendingRole, null);
  assert.equal(state.creates, 0);
  assert.deepEqual(host.mutations, []);
});

test("A failed create inventory closes new reservations until the host is verified again", async (t) => {
  const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
    await fixture(t);
  const worker = new StorageProvisioner({
    ...binding,
    pool,
    registry,
    host: adapter,
    authorization,
    log: new Log(() => {}),
  });
  const request = (creationKey: string) =>
    registry.create(actor, { label: "Purchases", creationKey }, async () => actor);
  const status = () => registry.automation!.status(pool);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await worker.runOnce();
  assert.ok("request" in (await request("first")));
  assert.equal((await status()).ready, true);

  state.extraRows = "other rotating";
  await worker.runOnce();
  const paused = await status();
  assert.equal(paused.operations[0].reason, "host-unavailable");
  assert.equal(paused.ready, false);
  await assert.rejects(request("second"), { status: 503, code: "storage-host-unavailable" });
  assert.ok("request" in (await request("first")));
  assert.deepEqual(host.mutations, []);
  assert.equal(state.creates, 0);

  // Keep this recovery probe separate from the paused operation's retry deadline.
  await pool.query(
    "update storage_control.host_operations set due_at=clock_timestamp()+interval '1 hour'",
  );
  state.extraRows = "";
  await worker.runOnce();
  assert.equal((await status()).ready, true);
  assert.ok("request" in (await request("second")));
});

for (const action of ["rotate", "cleanup", "cleanup-postcheck", "cleanup-absent"] as const) {
  test(`A failed ${action} inventory closes reservations until a fresh verification`, async (t) => {
    const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
      await fixture(t);
    const worker = new StorageProvisioner({
      ...binding,
      pool,
      registry,
      host: adapter,
      authorization,
      log: new Log(() => {}),
    });
    const request = (creationKey: string) =>
      registry.create(actor, { label: "Purchases", creationKey }, async () => actor);
    const status = () => registry.automation!.status(pool);
    await registry.setCreatorSite(operator, actor.trustedSiteId, true);
    await worker.runOnce();
    const pending = await request("first");
    assert.ok("request" in pending);
    for (let step = 0; step < 4; step++) await worker.runOnce();
    const workspace = await request("first");
    assert.ok("id" in workspace);
    const id = workspace.id;
    if (action === "rotate") {
      await registry.hostAction(
        operator,
        id,
        "rotate",
        (await status()).operations[0].revision,
        async () => operator,
      );
    } else {
      await registry.operate(operator, id, { state: "retired" }, async () => {});
      await registry.purge(operator, id, async () => operator);
      if (action === "cleanup-absent") {
        const name = workspace.model;
        await host.destroy(name, host.credentials.get(name)!.id);
      }
    }
    const mutations = host.mutations.length;
    let reads = 0;
    state.beforeInventory = async () => {
      if (++reads === (action === "cleanup-postcheck" ? 2 : 1)) state.extraRows = "other rotating";
    };
    await worker.runOnce();
    const paused = await status();
    assert.equal(paused.ready, false);
    assert.equal(paused.operations[0].state, "retrying");
    assert.equal(
      paused.operations[0].reason,
      action === "cleanup-postcheck" ? "outcome-unknown" : "host-unavailable",
    );
    assert.equal(host.mutations.length, mutations + (action === "cleanup-postcheck" ? 1 : 0));
    await assert.rejects(request("second"), { status: 503, code: "storage-host-unavailable" });
    // Keep the next successful probe independent of this operation's retry deadline.
    await pool.query(
      "update storage_control.host_operations set due_at=clock_timestamp()+interval '1 hour'",
    );
    state.beforeInventory = async () => {};
    state.extraRows = "";
    await worker.runOnce();
    assert.equal((await status()).ready, true);
    await pool.query(
      "update storage_control.host_operations set due_at=clock_timestamp() where id=$1",
      [id],
    );
    for (let step = 0; step < 4; step++) await worker.runOnce();
    assert.equal(
      (await status()).operations[0].operation,
      action === "rotate" ? "active" : "closed",
    );
    assert.ok("request" in (await request("second")));
  });
}

test("Host failures before inventory and after dispatch retain the verified observation", async (t) => {
  const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
    await fixture(t);
  const worker = new StorageProvisioner({
    ...binding,
    pool,
    registry,
    host: adapter,
    authorization,
    log: new Log(() => {}),
  });
  const status = () => registry.automation!.status(pool);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await worker.runOnce();
  await registry.create(actor, { label: "Purchases", creationKey: "purchase" }, async () => actor);
  const verified = await status();
  const calls = state.calls;
  state.status = 401;
  await worker.runOnce();
  const preflight = await status();
  assert.equal(preflight.operations[0].reason, "host-unavailable");
  assert.equal(preflight.ready, true);
  assert.deepEqual(preflight.lastVerifiedAt, verified.lastVerifiedAt);
  assert.equal(state.calls, calls);
  assert.deepEqual(host.mutations, []);

  state.status = 200;
  state.loseResponse = true;
  await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
  await worker.runOnce();
  const dispatched = await status();
  assert.equal(dispatched.ready, true);
  assert.equal(dispatched.operations[0].state, "blocked");
  assert.equal(dispatched.operations[0].reason, "outcome-unknown");
  assert.equal(state.creates, 1);
  assert.equal(host.credentials.size, 1);
});

test("A probe delayed during target resolution orders its later inventory failure after a create", async (t) => {
  const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
    await fixture(t);
  const worker = () =>
    new StorageProvisioner({
      ...binding,
      pool,
      registry,
      host: adapter,
      authorization,
      log: new Log(() => {}),
    });
  const active = worker();
  const status = () => registry.automation!.status(pool);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await active.runOnce();
  await registry.create(actor, { label: "Purchases", creationKey: "purchase" }, async () => actor);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let targets = 0;
  state.beforeTarget = async () => {
    if (++targets !== 1) return;
    entered.resolve();
    await release.promise;
  };
  const probing = worker().runOnce();
  await entered.promise;
  try {
    await active.runOnce();
    assert.equal(host.credentials.size, 1);
    assert.equal((await status()).ready, true);
    state.extraRows = "other rotating";
  } finally {
    release.resolve();
    await probing;
  }
  assert.equal((await status()).ready, false);
  await assert.rejects(
    registry.create(actor, { label: "Second", creationKey: "second" }, async () => actor),
    { status: 503, code: "storage-host-unavailable" },
  );
});

test("A failed periodic target verification withdraws readiness before reading inventory", async (t) => {
  const { binding, pool, registry, adapter, authorization, state } = await fixture(t);
  const worker = () =>
    new StorageProvisioner({
      ...binding,
      pool,
      registry,
      host: adapter,
      authorization,
      log: new Log(() => {}),
    });
  await worker().runOnce();
  assert.equal((await registry.automation!.status(pool)).ready, true);
  const calls = state.calls;
  state.status = 401;
  await worker().runOnce();
  assert.equal((await registry.automation!.status(pool)).ready, false);
  assert.equal(state.calls, calls);
});

for (const action of ["create", "probe"] as const) {
  for (const failsLater of [true, false]) {
    test(`A ${action} delayed during owner confirmation publishes its later ${failsLater ? "failed" : "healthy"} inventory`, async (t) => {
      const { binding, pool, registry, adapter, actor, operator, authorization, state, host } =
        await fixture(t);
      const worker = () =>
        new StorageProvisioner({
          ...binding,
          pool,
          registry,
          host: adapter,
          authorization,
          log: new Log(() => {}),
        });
      const active = worker();
      const status = () => registry.automation!.status(pool);
      const request = (creationKey: string) =>
        registry.create(actor, { label: "Purchases", creationKey }, async () => actor);
      await registry.setCreatorSite(operator, actor.trustedSiteId, true);
      await active.runOnce();
      if (action === "create") assert.ok("request" in (await request("first")));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let owners = 0;
      let lists = 0;
      state.beforeOwner = async () => {
        if (++owners !== 1) return;
        entered.resolve();
        await release.promise;
      };
      state.beforeInventory = async () => {
        lists++;
      };
      const checking = action === "create" ? active.runOnce() : worker().runOnce();
      await entered.promise;
      try {
        assert.equal(lists, 0);
        state.extraRows = failsLater ? "" : "other rotating";
        await worker().runOnce();
        assert.equal(lists, 1);
        assert.equal((await status()).ready, failsLater);
        state.extraRows = failsLater ? "other rotating" : "";
      } finally {
        release.resolve();
        await checking;
      }
      assert.equal(lists, 2);
      assert.equal((await status()).ready, !failsLater);
      if (failsLater) {
        if (action === "create")
          assert.equal((await status()).operations[0].reason, "host-unavailable");
        assert.deepEqual(host.mutations, []);
        await assert.rejects(request("second"), { status: 503, code: "storage-host-unavailable" });
        if (action === "create") assert.ok("request" in (await request("first")));
      } else {
        assert.equal(host.credentials.size, action === "create" ? 1 : 0);
        assert.ok("request" in (await request("second")));
      }
    });
  }
}

test("Owner confirmation failure retains create readiness and withdraws periodic readiness before listing", async (t) => {
  const { binding, pool, registry, adapter, actor, operator, authorization, state } =
    await fixture(t);
  const worker = () =>
    new StorageProvisioner({
      ...binding,
      pool,
      registry,
      host: adapter,
      authorization,
      log: new Log(() => {}),
    });
  const active = worker();
  const status = () => registry.automation!.status(pool);
  await registry.setCreatorSite(operator, actor.trustedSiteId, true);
  await active.runOnce();
  await registry.create(actor, { label: "Purchases", creationKey: "purchase" }, async () => actor);
  const verified = await status();
  let lists = 0;
  state.beforeInventory = async () => {
    lists++;
  };
  state.owner.password = "different";
  await active.runOnce();
  assert.equal((await status()).operations[0].reason, "ownership-conflict");
  assert.equal((await status()).ready, true);
  assert.deepEqual((await status()).lastVerifiedAt, verified.lastVerifiedAt);
  await worker().runOnce();
  assert.equal((await status()).ready, false);
  assert.equal(lists, 0);
});

test("Heroku rejects unverified targets, incomplete host inventory and arbitrary roles", async (t) => {
  const { adapter, state, addon, host, url } = await fixture(t);
  await assert.rejects(adapter.create("default", sendDirectly, readDirectly), fails("conflict"));
  await assert.rejects(
    adapter.destroy("--help", "3", sendDirectly, readDirectly),
    fails("conflict"),
  );
  state.status = 401;
  await assert.rejects(adapter.inventory(readDirectly), fails("unavailable"));
  state.status = 200;
  addon.plan.name = "heroku-postgresql:essential-0";
  await assert.rejects(adapter.inventory(readDirectly), fails("unavailable"));
  addon.plan.name = "heroku-postgresql:standard-0";
  addon.app.name = "--other";
  await assert.rejects(adapter.inventory(readDirectly), fails("unavailable"));
  addon.app.name = "fixture-tdas";
  const appId = addon.app.id;
  addon.app.id = addon.id;
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("conflict"));
  assert.equal(state.calls, 0);
  addon.app.id = appId;
  state.owner.pathname = "/core";
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("conflict"));
  state.owner = new URL(url);
  state.owner.password = "different";
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("conflict"));
  state.owner = new URL(url);
  for (const row of ["unrelated inactive", "default active", "truncat… active"]) {
    state.extraRows = row;
    await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("unavailable"));
  }
  assert.deepEqual(host.mutations, []);
});

test("Heroku verifies the same database role across create, inspect, rotation and deletion", async (t) => {
  const { adapter, state, host, hostDb } = await fixture(t);
  assert.deepEqual(await adapter.inventory(readDirectly), ["default"]);
  const created = await adapter.create(role, sendDirectly, readDirectly);
  assert.deepEqual(created, host.credentials.get(role));
  assert.deepEqual(await adapter.inventory(readDirectly), ["default", role]);
  assert.deepEqual(await adapter.inspect(role, readDirectly), created);
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("conflict"));
  const rotated = await adapter.rotate(role, created.id, sendDirectly, readDirectly);
  assert.equal(rotated.id, created.id);
  assert.notEqual(rotated.password, created.password);
  state.extraRows = " └─ as DATABASE on another app";
  await assert.rejects(
    adapter.destroy(role, created.id, sendDirectly, readDirectly),
    fails("conflict"),
  );
  state.extraRows = "";
  await adapter.destroy(role, created.id, sendDirectly, readDirectly);
  assert.equal(await adapter.inspect(role, readDirectly), undefined);
  await adapter.destroy(role, created.id, sendDirectly, readDirectly);
  assert.deepEqual(host.mutations, [`create:${role}`, `rotate:${role}`, `destroy:${role}`]);

  const replacement = await host.create(role, sendDirectly, readDirectly);
  await assert.rejects(
    adapter.destroy(role, created.id, sendDirectly, readDirectly),
    fails("conflict"),
  );
  await assert.rejects(
    adapter.rotate(role, created.id, sendDirectly, readDirectly),
    fails("conflict"),
  );
  assert.deepEqual(await host.inspect(role), replacement);

  // Even when the name disappears from both inventories, a renamed role still
  // holds the old identity. Cleanup cannot release its reservation as deleted.
  await hostDb.query(`alter role ${role} rename to external_login`);
  host.credentials.delete(role);
  await assert.rejects(
    adapter.destroy(role, replacement.id, sendDirectly, readDirectly),
    fails("conflict"),
  );
});

test("A lost create response never authorizes adoption by name and never leaks CLI diagnostics", async (t) => {
  const { adapter, state, host } = await fixture(t);
  state.loseResponse = true;
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("unknown"));
  assert.ok(await host.inspect(role));
  await assert.rejects(adapter.create(role, sendDirectly, readDirectly), fails("conflict"));
  assert.deepEqual(host.mutations, [`create:${role}`]);
});

for (const action of ["rotate", "cleanup"] as const) {
  test(`Heroku retries an earlier ${action} intent after consecutive add-on lookup body outages`, async (t) => {
    const {
      binding,
      pool,
      registry,
      actor,
      operator,
      authorization,
      state,
      host,
      addon,
      config,
      url,
    } = await fixture(t);
    let lookupFailure: "stall" | "interrupt" | undefined;
    const server = await standIn((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (lookupFailure) {
        res.write("{");
        if (lookupFailure === "interrupt") setImmediate(() => res.destroy());
      } else res.end(JSON.stringify(addon));
    });
    const outbound = new Outbound({
      connectTimeoutMs: 2000,
      headersTimeoutMs: 2000,
      idleTimeoutMs: 100,
      resolver: loopback,
      extraCa: [testCa()],
    });
    t.after(async () => {
      await outbound.close();
      await server.close();
    });
    const fetch = outbound.fetcher(true);
    const adapter = new HerokuStorageHost(config, url, pool, (input, init) => {
      assert.equal(input, `https://api.heroku.com/addons/${binding.addonId}`);
      return fetch(server.origin, init);
    });
    const worker = new StorageProvisioner({
      ...binding,
      pool,
      registry,
      host: adapter,
      authorization,
      log: new Log(() => {}),
    });
    const status = () => registry.automation!.status(pool);
    const request = () =>
      registry.create(actor, { label: "Purchases", creationKey: "first" }, async () => actor);
    await registry.setCreatorSite(operator, actor.trustedSiteId, true);
    await worker.runOnce();
    assert.ok("request" in (await request()));
    for (let step = 0; step < 4; step++) await worker.runOnce();
    const workspace = await request();
    assert.ok("id" in workspace);
    if (action === "rotate") {
      await registry.hostAction(
        operator,
        workspace.id,
        "rotate",
        (await status()).operations[0].revision,
        async () => operator,
      );
    } else {
      await registry.operate(operator, workspace.id, { state: "retired" }, async () => {});
      await registry.purge(operator, workspace.id, async () => operator);
    }
    state.loseResponse = true;
    await worker.runOnce();
    assert.equal((await status()).operations[0].reason, "outcome-unknown");
    const pending = (await pool.query("select intent from storage_control.host_operations")).rows[0]
      .intent;
    assert.equal(pending.action, action);
    const mutations = [...host.mutations];
    const calls = state.calls;
    state.loseResponse = false;
    for (const kind of ["stall", "interrupt"] as const) {
      lookupFailure = kind;
      await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
      await worker.runOnce();
      const unavailable = (await status()).operations[0];
      assert.equal(unavailable.state, "retrying");
      assert.equal(unavailable.reason, "host-unavailable");
      assert.deepEqual(
        (await pool.query("select intent from storage_control.host_operations")).rows[0].intent,
        pending,
      );
      assert.deepEqual(host.mutations, mutations);
      assert.equal(state.calls, calls);
    }
    lookupFailure = undefined;
    await pool.query("update storage_control.host_operations set due_at=clock_timestamp()");
    for (let step = 0; step < 4; step++) await worker.runOnce();
    assert.equal(
      (await status()).operations[0].operation,
      action === "rotate" ? "active" : "closed",
    );
    assert.equal((await status()).operations[0].pendingAction, null);
    assert.equal(
      host.mutations.filter((value) =>
        value.startsWith(action === "rotate" ? "rotate:" : "destroy:"),
      ).length,
      3,
    );
  });
}

test("Heroku preserves callback ServiceErrors before dispatch and uncertainty after a mutation", async (t) => {
  const { adapter, host } = await fixture(t);
  const refusal = new ServiceError(
    503,
    "storage-host-unavailable",
    "Storage capacity is unavailable",
  );
  await assert.rejects(
    adapter.inventory(async () => {
      throw refusal;
    }),
    (error) => error === refusal,
  );
  const created = await adapter.create(role, sendDirectly, readDirectly);
  await assert.rejects(
    adapter.rotate(
      role,
      created.id,
      async () => {
        throw refusal;
      },
      readDirectly,
    ),
    (error) => error === refusal,
  );
  assert.deepEqual(host.mutations, [`create:${role}`]);
  await assert.rejects(
    adapter.rotate(
      role,
      created.id,
      async (_inventory, send) => {
        await send();
        throw refusal;
      },
      readDirectly,
    ),
    fails("unknown"),
  );
  assert.deepEqual(host.mutations, [`create:${role}`, `rotate:${role}`]);
});
