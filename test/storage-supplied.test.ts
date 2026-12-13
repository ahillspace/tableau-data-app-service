/**
 * Some managed PostgreSQL hosts let no customer login create roles; their credential API creates
 * named logins instead and makes the database owner a member of each. With
 * STORAGE_ROLE_PROVISIONING=supplied, TDAS names the logins a workspace needs, the operator enrolls
 * their host credentials, and TDAS verifies each one before provisioning the workspace with it.
 * This server authenticates with SCRAM so the password proof is real.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { errorMonitor } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { load, runApi } from "../src/main.ts";
import { Log } from "../src/platform/log.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { installStorage } from "../src/storage/install.ts";
import { identifier, literal, storagePool } from "../src/storage/postgres.ts";
import { Registry } from "../src/storage/registry.ts";
import { ADMIN, WORKSPACES } from "../src/storage/service.ts";
import { freshDatabase, sealingKeysEnv, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import {
  type LocalPostgres,
  makeCertificates,
  startPostgres,
  stopPostgres,
} from "./support/postgres.ts";
import { TableauStandIn } from "./support/tableau.ts";

const SUPERUSER_PASSWORD = "synthetic-host-superuser";
const OWNER_PASSWORD = "synthetic-host-owner";

test("supplied Storage logins are verified, provisioned and released without CREATEROLE", {
  timeout: 90000,
}, async (t) => {
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  const root = await mkdtemp(join(tmpdir(), "tdas-storage-supplied-"));
  let postgres: LocalPostgres | undefined;
  resources.defer(async () => {
    await stopPostgres(postgres);
    await rm(root, { recursive: true, force: true });
  });
  makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
  const ca = await readFile(join(root, "ca.crt"), "utf8");
  const server = await startPostgres(root, root, SUPERUSER_PASSWORD);
  postgres = server;
  const core = await freshDatabase();
  resources.adopt(core, (value) => value.close());
  const tableau = await new TableauStandIn().start();
  resources.adopt(tableau, (value) => value.close());
  const identity = await identityHarness(core.db, tableau);
  resources.adopt(identity, (value) => value.close());
  const url = (user: string, password: string, database: string) =>
    `postgresql://${user}:${encodeURIComponent(password)}@localhost:${server.port}/${database}`;
  const pool = (href: string) => {
    const value = storagePool(href, { ca }, 1);
    resources.adopt(value, (value) => value.end());
    return value;
  };

  // The host: a database owner without CREATEROLE, an empty host schema, a monitoring extension,
  // a utility login and a credential API that grants the owner membership in each login.
  const host = pool(url("tdas", SUPERUSER_PASSWORD, "postgres"));
  await mkdir(join(root, "tablespace"));
  await host.query(`create tablespace host_temp location ${literal(join(root, "tablespace"))}`);
  for (const statement of [
    `create role host_owner login password ${literal(OWNER_PASSWORD)}`,
    "create role host_utility login",
    "create database storage owner host_owner",
    "create database dirty owner host_owner",
    "grant connect on database storage to host_utility",
  ])
    await host.query(statement);
  const hostStorage = pool(url("tdas", SUPERUSER_PASSWORD, "storage"));
  await hostStorage.query(`create schema host_ext authorization tdas;
    grant usage on schema host_ext to host_owner;
    create extension pg_stat_statements schema public`);
  await pool(url("tdas", SUPERUSER_PASSWORD, "dirty")).query(
    "create table public.leftover (id int)",
  );
  const credential = async (name: string, password: string) => {
    await host.query(`create role ${identifier(name)} login password ${literal(password)};
      grant ${identifier(name)} to host_owner with admin true, inherit true, set true;
      grant connect on database storage to ${identifier(name)};
      grant create on tablespace host_temp to ${identifier(name)}`);
  };

  const storageUrl = url("host_owner", OWNER_PASSWORD, "storage");
  const control = pool(storageUrl);
  await assert.rejects(installStorage(control), /CREATEROLE/);
  await assert.rejects(
    installStorage(pool(url("host_owner", OWNER_PASSWORD, "dirty")), "supplied"),
    /fresh dedicated database/,
  );
  await installStorage(control, "supplied");
  await installStorage(control, "supplied");

  const keys = testKeys();
  const lines: string[] = [];
  const bootstrapPath = join(root, "bootstrap.json");
  await writeFile(
    bootstrapPath,
    JSON.stringify({
      publicOrigin: SERVICE_ORIGIN,
      deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
      firstOperator: {
        deploymentId: DEPLOYMENT,
        siteContentUrl: "alpha",
        username: "op@example.com",
      },
    }),
  );
  const start = async () => {
    const runner = await runApi(
      load(
        {
          BOOTSTRAP: bootstrapPath,
          DATABASE_URL: core.url,
          DATABASE_CA_CERT: process.env.TDAS_TEST_PG_CA as string,
          SEALING_KEYS: sealingKeysEnv(keys),
          PORT: "0",
          STORAGE_DATABASE_URL: storageUrl,
          STORAGE_DATABASE_CA_CERT: ca,
          STORAGE_ROLE_PROVISIONING: "supplied",
          STORAGE_WORKSPACE_CONNECTIONS: "3",
        },
        new Log((line) => lines.push(line)),
      ),
    );
    resources.adopt(runner, (value) => value.stop());
    return `http://127.0.0.1:${runner.port}`;
  };
  const origin = await start();
  const replica = await start();
  const request = async (
    href: string,
    bearer: string,
    method = "GET",
    body?: unknown,
    status = 200,
    target = origin,
  ) => {
    const response = await fetch(`${target}${href}`, {
      method,
      headers: {
        "tableau-service-authorization": `Bearer ${bearer}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text.slice(0, 1000));
    return { text, json: JSON.parse(text) };
  };

  const ownerSignIn = await tableauSignIn(identity, tableau, {
    userName: "op@example.com",
    userId: "op@example.com",
    siteContentUrl: "alpha",
    siteId: "site-a",
  });
  const op = await operatorSignIn(identity, ownerSignIn.cookie);
  const builder = await tableauSignIn(identity, tableau, {
    userName: "builder@example.com",
    userId: "builder@example.com",
    siteContentUrl: "alpha",
    siteId: "site-a",
  });
  const author = await appSignIn(identity, builder.cookie, "supplied-app");
  const otherAuthor = await appSignIn(identity, ownerSignIn.cookie, "supplied-app");
  const site = await core.db.selectFrom("trusted_sites").select("id").executeTakeFirstOrThrow();
  assert.equal((await request(ADMIN, op.bearer)).json.state, "available");

  // A monitoring extension in a schema workspace logins could use makes Storage unready.
  await hostStorage.query(`create schema open_ext authorization tdas;
    grant usage on schema open_ext to public;
    create extension citext schema open_ext`);
  assert.equal((await request(ADMIN, op.bearer)).json.state, "unavailable");
  await hostStorage.query("drop schema open_ext cascade");
  assert.equal((await request(ADMIN, op.bearer)).json.state, "available");

  const creationKey = "supplied-1";
  const offer = { label: "Supplied", creationKey };
  await request(WORKSPACES, author.bearer, "POST", offer, 403);
  await request(`${ADMIN}/sites/${site.id}`, op.bearer, "PUT", { enabled: true });
  const discovered = (await request("/v1/discovery", author.bearer)).json.services.find(
    ({ id }: { id: string }) => id === "storage",
  );
  assert.deepEqual(
    discovered.actions.map(({ href }: { href: string }) => href),
    [WORKSPACES, WORKSPACES],
  );
  const begin = async (bearer = author.bearer, target = origin) =>
    (await request(WORKSPACES, bearer, "POST", offer, 202, target)).json.request;
  const pending = await begin();
  assert.deepEqual(pending, await begin(author.bearer, replica));
  assert.equal(pending.state, "awaiting-logins");
  const other = await begin(otherAuthor.bearer);
  assert.notEqual(other.id, pending.id);
  await request(WORKSPACES, author.bearer, "POST", { ...offer, label: "Changed" }, 409);
  const endpoint = `${ADMIN}/workspaces/${pending.id.toUpperCase()}/logins`;
  await request(endpoint, author.bearer, "GET", undefined, 403);
  const { logins } = (await request(endpoint, op.bearer)).json;
  const status = (await request(ADMIN, op.bearer)).json;
  assert.ok(
    status.loginRequests.some(
      (r: { id: string; label: string }) => r.id === pending.id && r.label === offer.label,
    ),
  );
  await request(
    `${ADMIN}/workspaces/00000000-0000-4000-8000-000000000000/logins`,
    op.bearer,
    "GET",
    undefined,
    404,
  );
  const namespace = logins.model.replace(/_model$/, "");
  assert.match(namespace, /^w_[0-9a-f]{32}$/);
  assert.deepEqual(logins, {
    model: `${namespace}_model`,
    reader: `${namespace}_reader`,
    editor: `${namespace}_editor`,
  });
  const secret = () => `${randomBytes(24).toString("base64url")}%41@/`;
  const passwords = { model: secret(), reader: secret(), editor: secret() };
  await request(endpoint, author.bearer, "PUT", { passwords }, 403);
  await request(WORKSPACES, author.bearer, "POST", { ...offer, passwords }, 400);
  const refused = async (body: unknown, pattern: RegExp) => {
    const { json, text } = await request(endpoint, op.bearer, "PUT", body, 422);
    assert.equal(json.error.code, "storage-login-refused");
    assert.match(json.error.message, pattern);
    for (const value of Object.values(passwords)) assert.equal(text.includes(value), false);
  };
  await refused({ passwords }, /model login .* does not exist/);
  for (const kind of ["model", "reader", "editor"] as const)
    await credential(logins[kind], passwords[kind]);

  const reader = identifier(logins.reader);
  for (const [privilege, delegation] of [
    ["create on database storage", false],
    ["temporary on database storage", false],
    ["connect on database storage", true],
    ["create on tablespace host_temp", true],
    ["create on tablespace pg_default", false],
  ] as const) {
    await host.query(`grant ${privilege} to ${reader} ${delegation ? "with grant option" : ""}`);
    await refused({ passwords }, /reader login .* plain login/);
    await host.query(`revoke ${delegation ? "grant option for" : ""} ${privilege} from ${reader}`);
  }

  await host.query(`alter role ${identifier(logins.model)} createdb`);
  await refused({ passwords }, /model login .* plain login/);
  await host.query(`alter role ${identifier(logins.model)} nocreatedb`);
  await host.query(`grant pg_read_all_data to ${identifier(logins.reader)}`);
  await refused({ passwords }, /reader login .* plain login/);
  await host.query(`revoke pg_read_all_data from ${identifier(logins.reader)}`);
  await host.query(`grant ${identifier(logins.editor)} to host_utility`);
  await refused({ passwords }, /editor login .* plain login/);
  await host.query(`revoke ${identifier(logins.editor)} from host_utility`);
  await hostStorage.query(`create table public.owned_by_login (id int);
    alter table public.owned_by_login owner to ${identifier(logins.reader)}`);
  await refused({ passwords }, /reader login .* plain login/);
  await hostStorage.query("drop table public.owned_by_login");
  await refused(
    { passwords: { ...passwords, editor: secret() } },
    /editor login .* could not sign in/,
  );
  await request(endpoint, op.bearer, "PUT", { passwords: { ...passwords, extra: "x" } }, 400);
  assert.equal(
    (await hostStorage.query("select to_regnamespace($1) as found", [namespace])).rows[0]?.found,
    null,
  );

  const withFullLogin = async (password: string, action: () => Promise<void>) => {
    const occupied = storagePool(url(logins.editor, password, "storage"), { ca }, 1);
    try {
      await occupied.query("select 1");
      const { rows } = await hostStorage.query<{ count: number }>(
        "select count(*)::int as count from pg_stat_activity where usename=$1",
        [logins.editor],
      );
      await host.query(
        `alter role ${identifier(logins.editor)} connection limit ${rows[0]!.count}`,
      );
      const probe = storagePool(url(logins.editor, password, "storage"), { ca }, 1);
      try {
        await assert.rejects(probe.query("select 1"), { code: "53300" });
      } finally {
        await probe.end();
      }
      await action();
    } finally {
      await host.query(`alter role ${identifier(logins.editor)} connection limit -1`);
      await occupied.end();
    }
  };
  const unavailable = async (href: string, bearer: string, method: string, body: unknown) => {
    const { json, text } = await request(href, bearer, method, body, 503);
    assert.equal(json.error.code, "storage-login-unavailable");
    assert.equal(json.error.retryAfterSeconds, 5);
    for (const value of Object.values(passwords)) assert.equal(text.includes(value), false);
  };
  const withInterruptedControl = async (action: () => Promise<void>) => {
    const verify = Registry.prototype.verifyLogins;
    const proof = t.mock.method(
      Registry.prototype,
      "verifyLogins",
      async function (this: Registry, ...args: Parameters<typeof verify>) {
        const credentials = await verify.apply(this, args);
        const db = args[0];
        assert.ok(db instanceof pg.Client);
        const { rows } = await db.query<{ pid: number }>("select pg_backend_pid() as pid");
        const interrupted = new Promise<void>((resolve) => db.once(errorMonitor, () => resolve()));
        await hostStorage.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
        await interrupted;
        return credentials;
      },
    );
    try {
      await action();
      assert.equal(proof.mock.callCount(), 1);
    } finally {
      proof.mock.restore();
    }
    assert.ok((await request("/v1/definitions", author.bearer)).json.definitions);
  };
  await t.test("manual enrollment survives an interrupted control connection", async () => {
    await withInterruptedControl(async () => {
      const { json } = await request(endpoint, op.bearer, "PUT", { passwords }, 503);
      assert.equal(json.error.code, "storage-unavailable");
    });
    assert.equal((await request(endpoint, op.bearer)).json.state, "awaiting-logins");
  });
  await t.test("manual enrollment defers an occupied host login", async () => {
    await withFullLogin(passwords.editor, async () => {
      await unavailable(endpoint, op.bearer, "PUT", { passwords });
      assert.equal((await request(endpoint, op.bearer)).json.state, "awaiting-logins");
    });
  });

  // Disabling creation cancels outstanding requests and removes any staged credentials.
  await request(endpoint, op.bearer, "PUT", { passwords });
  await request(`${ADMIN}/sites/${site.id}`, op.bearer, "PUT", { enabled: false });
  await request(endpoint, op.bearer, "PUT", { passwords }, 404);
  await request(WORKSPACES, author.bearer, "POST", offer, 403);
  await request(`${ADMIN}/sites/${site.id}`, op.bearer, "PUT", { enabled: true });
  assert.deepEqual(await begin(), pending);
  await request(endpoint, op.bearer, "PUT", { passwords });
  // A predecessor accepted mixed-case IDs and sealed pending credentials against that spelling.
  const legacySealer = new Sealer(keys);
  const legacyCredentials = Object.fromEntries(
    Object.entries(passwords).map(([role, value]) => [
      role,
      legacySealer.seal("storage-role", `${pending.id.toUpperCase()}:${role}`, value),
    ]),
  );
  await control.query("update storage_control.login_requests set credentials=$2 where id=$1", [
    pending.id,
    legacyCredentials,
  ]);
  await request(endpoint, op.bearer, "PUT", { passwords });
  assert.equal((await request(endpoint, op.bearer)).json.state, "enrolled");
  await t.test("manual activation retains enrollment while a host login is occupied", async () => {
    await withFullLogin(passwords.editor, async () => {
      await unavailable(WORKSPACES, author.bearer, "POST", offer);
      assert.equal((await request(endpoint, op.bearer)).json.state, "enrolled");
      assert.equal(
        (await control.query("select from storage_control.workspaces where id=$1", [pending.id]))
          .rowCount,
        0,
      );
    });
  });
  await t.test(
    "manual activation preserves enrollment across an interrupted control connection",
    async () => {
      await withInterruptedControl(async () => {
        const { json } = await request(WORKSPACES, author.bearer, "POST", offer, 503);
        assert.equal(json.error.code, "storage-unavailable");
      });
      assert.equal((await request(endpoint, op.bearer)).json.state, "enrolled");
      assert.equal(
        (await control.query("select from storage_control.workspaces where id=$1", [pending.id]))
          .rowCount,
        0,
      );
    },
  );
  const [first, second] = await Promise.all([
    request(WORKSPACES, author.bearer, "POST", offer, 200, origin),
    request(WORKSPACES, author.bearer, "POST", offer, 200, replica),
  ]);
  const created = first.json.workspace;
  assert.equal(created.id, pending.id);
  assert.equal(second.json.workspace.id, created.id);
  await t.test(
    "an unchanged login refresh cannot succeed on an interrupted control connection",
    async () => {
      await withInterruptedControl(async () => {
        const { json } = await request(endpoint, op.bearer, "PUT", { passwords }, 503);
        assert.equal(json.error.code, "storage-unavailable");
      });
      await request(endpoint, op.bearer, "PUT", { passwords });
      assert.equal((await request(endpoint, op.bearer)).json.state, "active");
      assert.equal(
        (await control.query("select from storage_control.workspaces where id=$1", [pending.id]))
          .rowCount,
        1,
      );
    },
  );
  assert.equal((await request(ADMIN, op.bearer)).json.loginRequests.length, 0);
  const replay = (await request(WORKSPACES, author.bearer, "POST", offer)).json;
  assert.equal(replay.workspace.id, created.id);
  await request(WORKSPACES, author.bearer, "POST", { ...offer, passwords }, 400);
  const w = `${WORKSPACES}/${created.id}`;
  const migrated = await request(`${w}/migrations`, author.bearer, "POST", {
    id: "001",
    predecessor: 0,
    sql: `create table note (id int primary key, body text not null);
      insert into note values (1, 'hello');
      create function backend_pid() returns int language sql stable as $$select pg_backend_pid()$$;
      grant execute on function backend_pid() to ${identifier(logins.reader)}, ${identifier(logins.editor)};`,
  });
  assert.equal(migrated.json.revision, 1);
  const read = await request(`${w}/graphql`, author.bearer, "POST", {
    query: "{ allNotes { nodes { body } } }",
  });
  assert.deepEqual(read.json.data.allNotes.nodes, [{ body: "hello" }]);
  const written = await request(`${w}/graphql`, author.bearer, "POST", {
    query: `mutation { createNote(input:{note:{rowId:2, body:"world"}}) { note { body } } }`,
  });
  assert.equal(written.json.data?.createNote.note.body, "world", written.text);
  for (const kind of ["model", "reader", "editor"] as const) {
    const login = pool(url(logins[kind], passwords[kind], "storage"));
    assert.equal((await login.query("select session_user as name")).rows[0]?.name, logins[kind]);
    await assert.rejects(login.query("select * from storage_control.workspaces"), {
      code: "42501",
    });
    await assert.rejects(login.query("select * from public.pg_stat_statements"), {
      code: "42501",
    });
  }

  // Warm every role and schema cache in both replicas. The server PID identifies the actual session.
  await request(`${w}/access`, author.bearer, "PUT", { version: 0, site: "read", grants: [] });
  const backends = async (target: string): Promise<number[]> => {
    const model = (
      await request(
        `${w}/query`,
        author.bearer,
        "POST",
        { sql: "select pg_backend_pid() as pid" },
        200,
        target,
      )
    ).json.rows[0].pid;
    const dataPid = async (bearer: string) => {
      const result = await request(
        `${w}/graphql`,
        bearer,
        "POST",
        { query: "{ backendPid }" },
        200,
        target,
      );
      return result.json.data.backendPid;
    };
    return [model, await dataPid(otherAuthor.bearer), await dataPid(author.bearer)];
  };
  const allBackends = async () => (await Promise.all([origin, replica].map(backends))).flat();
  const before = await allBackends();
  assert.equal(new Set(before).size, 6);
  // Two refreshes may occupy the control budget while admitted work checks its revision.
  const admission = Promise.withResolvers<void>();
  const releaseAdmission = Promise.withResolvers<void>();
  const current = Registry.prototype.current;
  let held = false;
  const check = t.mock.method(
    Registry.prototype,
    "current",
    async function (this: Registry, ...args: Parameters<typeof current>) {
      if (args[2] && !held) {
        held = true;
        admission.resolve();
        await releaseAdmission.promise;
      }
      return current.apply(this, args);
    },
  );
  let execution: ReturnType<typeof request> | undefined;
  let refreshes: Promise<unknown> | undefined;
  try {
    execution = request(`${w}/graphql`, author.bearer, "POST", { query: "{ backendPid }" });
    await admission.promise;
    refreshes = Promise.all(
      Array.from({ length: 2 }, () => request(endpoint, op.bearer, "PUT", { passwords })),
    );
    const deadline = Date.now() + 5000;
    while (
      (
        await hostStorage.query(
          "select count(*)::int as waiting from pg_stat_activity where datname='storage' and wait_event='advisory' and query like '%workspace_lock_key%'",
        )
      ).rows[0].waiting < 2
    ) {
      assert.ok(
        Date.now() < deadline,
        "both refreshes wait for the admitted workspace transaction",
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    releaseAdmission.resolve();
    const completed = await execution;
    assert.equal(typeof completed.json.data.backendPid, "number");
    await refreshes;
  } finally {
    releaseAdmission.resolve();
    await Promise.allSettled([execution, refreshes]);
    check.mock.restore();
  }
  // Supplied-mode model admission checks owner and credential generation together after waits.
  const ownerBarrier = await hostStorage.connect();
  try {
    await ownerBarrier.query(
      "select pg_advisory_lock(hashtextextended($1, 7147460391271::bigint))",
      [namespace],
    );
    const pending = request(`${w}/query`, author.bearer, "POST", { sql: "select 1 as value" }, 403);
    const deadline = Date.now() + 5000;
    while (
      !(
        await host.query(
          "select exists(select from pg_stat_activity where datname='storage' and usename=$1 and wait_event='advisory') as waiting",
          [logins.model],
        )
      ).rows[0].waiting
    ) {
      assert.ok(Date.now() < deadline, "supplied model admission reaches its resource wait");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await request(`${ADMIN}/workspaces/${created.id}`, op.bearer, "PATCH", {
      ownerId: otherAuthor.principal.identityId,
    });
    await ownerBarrier.query("select pg_advisory_unlock_all()");
    assert.equal((await pending).json.error.code, "storage-owner-required");
    await request(`${ADMIN}/workspaces/${created.id}`, op.bearer, "PATCH", {
      ownerId: author.principal.identityId,
    });
  } finally {
    await ownerBarrier.query("select pg_advisory_unlock_all()");
    ownerBarrier.release();
  }
  const rotated = { model: secret(), reader: secret(), editor: secret() };
  for (const kind of ["model", "reader", "editor"] as const)
    await host.query(`alter role ${identifier(logins[kind])} password ${literal(rotated[kind])}`);
  await refused({ passwords }, /could not sign in/);
  const state = async () =>
    (
      await control.query(
        "select credential_version, credentials->'proof' as proof, journal_proof from storage_control.workspaces where id=$1",
        [created.id],
      )
    ).rows[0];
  const old = await state();
  await hostStorage.query(
    `create table public.host_note (id int); grant select on public.host_note to ${identifier(logins.reader)}`,
  );
  await refused({ passwords: rotated }, /plain login|outside|privileges/i);
  await hostStorage.query("drop table public.host_note");
  await t.test(
    "manual refresh retains current credentials while a host login is occupied",
    async () => {
      await withFullLogin(rotated.editor, async () => {
        await unavailable(endpoint, op.bearer, "PUT", { passwords: rotated });
        assert.deepEqual(await state(), old);
      });
    },
  );
  await request(endpoint, op.bearer, "PUT", { passwords: rotated });
  await request(endpoint, op.bearer, "PUT", { passwords: rotated });
  assert.deepEqual(await state(), { ...old, credential_version: old.credential_version + 1 });
  const after = await allBackends();
  assert.equal(new Set(after).size, 6);
  assert.equal(
    after.some((pid) => before.includes(pid)),
    false,
  );
  assert.deepEqual(
    (
      await request(
        `${w}/graphql`,
        author.bearer,
        "POST",
        { query: "{ allNotes { nodes { body } } }" },
        200,
        replica,
      )
    ).json.data.allNotes.nodes
      .map((n: { body: string }) => n.body)
      .sort(),
    ["hello", "world"],
  );
  const next = await request(
    `${w}/migrations`,
    author.bearer,
    "POST",
    { id: "002", predecessor: 1, sql: "create table another_note(id int)" },
    200,
    replica,
  );
  assert.equal(next.json.revision, 2);
  await hostStorage.query(`grant usage on schema host_ext to ${reader}`);
  assert.equal((await request(ADMIN, op.bearer)).json.state, "unavailable");
  await hostStorage.query(`revoke usage on schema host_ext from ${reader}`);
  assert.equal((await request(ADMIN, op.bearer)).json.state, "available");

  const operatorWorkspace = `${ADMIN}/workspaces/${created.id}`;
  await request(operatorWorkspace, op.bearer, "PATCH", { state: "retired" });
  await request(endpoint, op.bearer, "PUT", { passwords: rotated }, 409);
  const purged = (await request(operatorWorkspace, op.bearer, "DELETE", { confirm: created.id }))
    .json.workspace;
  assert.ok(purged.purgedAt);
  assert.deepEqual(purged.loginsToRemove, [logins.model, logins.reader, logins.editor]);
  const {
    rows: [released],
  } = await hostStorage.query(
    `select to_regnamespace($1) as namespace,
      (select count(*) from pg_roles r where r.rolname = any($2::name[])
        and has_database_privilege(r.oid, current_database(), 'CONNECT')) as connectable,
      (select count(*) from pg_shdepend d join pg_roles r on r.oid = d.refobjid
        where r.rolname = any($2::name[]) and d.classid <> 'pg_tablespace'::regclass) as held`,
    [namespace, Object.values(logins)],
  );
  assert.deepEqual(released, { namespace: null, connectable: "0", held: "0" });
  await assert.rejects(
    pool(url(logins.reader, rotated.reader, "storage")).query("select 1"),
    /permission denied for database|does not have CONNECT/,
  );
  for (const login of Object.values(logins) as string[])
    await host.query(`drop owned by ${identifier(login)}; drop role ${identifier(login)}`);
  const replayed = (await request(operatorWorkspace, op.bearer, "DELETE", { confirm: created.id }))
    .json.workspace;
  assert.equal(replayed.purgedAt, purged.purgedAt);
  assert.equal(replayed.loginsToRemove, undefined);

  const logged = lines.join("\n");
  for (const value of [...Object.values(passwords), ...Object.values(rotated), OWNER_PASSWORD])
    assert.equal(logged.includes(value), false);
});
