import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { inspect } from "node:util";
import { HerokuStorageHost } from "../src/storage/heroku.ts";
import { HostError } from "../src/storage/host.ts";
import { storageHostHarness } from "./support/storage-host.ts";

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
  const { binding, url, pool, host, hostDb } = await storageHostHarness(t);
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
    loseResponse: false,
    calls: 0,
  };
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, `https://api.heroku.com/addons/${binding.addonId}`);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${config.token}`);
    assert.equal(headers.get("accept"), "application/vnd.heroku+json; version=3");
    return Response.json(state.status === 200 ? addon : { message: config.token }, {
      status: state.status,
    });
  };

  async function command(args: string[]) {
    state.calls++;
    const [cmd, database, ...flags] = args;
    assert.equal(database, binding.addonId);
    assert.deepEqual(flags.splice(-2), ["--app", addon.app.name]);
    if (cmd === "pg:credentials") {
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
    assert.ok(name === "default" || name === role);
    const current = host.credentials.get(name);
    if (cmd === "pg:credentials:url") {
      assert.deepEqual(rest, []);
      const db = new URL(state.owner);
      db.protocol = "postgres:";
      if (name !== "default") {
        assert.ok(current);
        db.username = name;
        db.password = current.password;
      }
      return `Connection information for ${name} credential.\nConnection info string:\n  "sensitive"\nConnection URL:\n  ${db.href}\n\n`;
    }
    assert.equal(name, role);
    if (cmd === "pg:credentials:create") {
      assert.deepEqual(rest, []);
      await host.create(name);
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
  return { adapter, state, addon, url, host, hostDb };
}

test("Heroku rejects unverified targets, incomplete host inventory and arbitrary roles", async (t) => {
  const { adapter, state, addon, host, url } = await fixture(t);
  await assert.rejects(adapter.create("default"), fails("conflict"));
  await assert.rejects(adapter.destroy("--help", "3"), fails("conflict"));
  state.status = 401;
  await assert.rejects(adapter.inventory(), fails("unavailable"));
  state.status = 200;
  addon.plan.name = "heroku-postgresql:essential-0";
  await assert.rejects(adapter.inventory(), fails("unavailable"));
  addon.plan.name = "heroku-postgresql:standard-0";
  addon.app.name = "--other";
  await assert.rejects(adapter.inventory(), fails("unavailable"));
  addon.app.name = "fixture-tdas";
  const appId = addon.app.id;
  addon.app.id = addon.id;
  await assert.rejects(adapter.create(role), fails("conflict"));
  assert.equal(state.calls, 0);
  addon.app.id = appId;
  state.owner.pathname = "/core";
  await assert.rejects(adapter.create(role), fails("conflict"));
  state.owner = new URL(url);
  state.owner.password = "different";
  await assert.rejects(adapter.create(role), fails("conflict"));
  state.owner = new URL(url);
  for (const row of ["unrelated inactive", "default active", "truncat… active"]) {
    state.extraRows = row;
    await assert.rejects(adapter.create(role), fails("unavailable"));
  }
  assert.deepEqual(host.mutations, []);
});

test("Heroku verifies the same database role across create, inspect, rotation and deletion", async (t) => {
  const { adapter, state, host, hostDb } = await fixture(t);
  assert.deepEqual(await adapter.inventory(), ["default"]);
  const created = await adapter.create(role);
  assert.deepEqual(created, host.credentials.get(role));
  assert.deepEqual(await adapter.inventory(), ["default", role]);
  assert.deepEqual(await adapter.inspect(role), created);
  await assert.rejects(adapter.create(role), fails("conflict"));
  const rotated = await adapter.rotate(role, created.id);
  assert.equal(rotated.id, created.id);
  assert.notEqual(rotated.password, created.password);
  state.extraRows = " └─ as DATABASE on another app";
  await assert.rejects(adapter.destroy(role, created.id), fails("conflict"));
  state.extraRows = "";
  await adapter.destroy(role, created.id);
  assert.equal(await adapter.inspect(role), undefined);
  await adapter.destroy(role, created.id);
  assert.deepEqual(host.mutations, [`create:${role}`, `rotate:${role}`, `destroy:${role}`]);

  const replacement = await host.create(role);
  await assert.rejects(adapter.destroy(role, created.id), fails("conflict"));
  await assert.rejects(adapter.rotate(role, created.id), fails("conflict"));
  assert.deepEqual(await host.inspect(role), replacement);

  // Even when the name disappears from both inventories, a renamed role still
  // holds the old identity. Cleanup cannot release its reservation as deleted.
  await hostDb.query(`alter role ${role} rename to external_login`);
  host.credentials.delete(role);
  await assert.rejects(adapter.destroy(role, replacement.id), fails("conflict"));
});

test("A lost create response never authorizes adoption by name and never leaks CLI diagnostics", async (t) => {
  const { adapter, state, host } = await fixture(t);
  state.loseResponse = true;
  await assert.rejects(adapter.create(role), fails("unknown"));
  assert.ok(await host.inspect(role));
  await assert.rejects(adapter.create(role), fails("conflict"));
  assert.deepEqual(host.mutations, [`create:${role}`]);
});
