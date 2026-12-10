import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import type pg from "pg";
import type { Principal } from "../src/identity/types.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { assertStorageReady, installStorage } from "../src/storage/install.ts";
import { identifier, storagePool } from "../src/storage/postgres.ts";
import { ADMIN, storageDeployment, WORKSPACES } from "../src/storage/service.ts";
import { caCert, freshDatabase, freshDatabaseUrl, sealingKeysEnv, testKeys } from "./support/db.ts";

async function storageDatabase(t: TestContext) {
  const url = new URL(await freshDatabaseUrl());
  const tls = { ca: caCert() };
  const host = storagePool(url.href, tls, 1);
  t.after(() => host.end());
  const owner = `owner_${randomUUID().replaceAll("-", "")}`;
  await host.query(`create role ${owner} login createrole;
    alter database ${identifier(url.pathname.slice(1))} owner to ${owner}`);
  url.username = owner;
  url.password = "test-only";
  const db = storagePool(url.href, tls, 2);
  t.after(() => db.end());
  return { db, url, tls };
}

test("a Storage installation keeps its first provisioning mode across replicas and repeated init", async (t) => {
  const { db, url, tls } = await storageDatabase(t);
  await installStorage(db, "supplied");
  await assert.rejects(installStorage(db, "create"), /provisioning/i);
  await assert.rejects(assertStorageReady(db, "create"), /provisioning/i);
  await assertStorageReady(db, "supplied");

  const core = await freshDatabase();
  t.after(core.close);
  const actor: Principal = {
    kind: "operator",
    identityId: randomUUID(),
    trustedSiteId: randomUUID(),
    sessionId: randomUUID(),
    appId: null,
    identity: { deploymentId: "d", siteId: "s", userId: "u" },
    siteContentUrl: "site",
    userName: "user",
    attribution: {},
    location: { verified: true },
    expiresAt: new Date(Date.now() + 60000),
  };
  await db.query("insert into storage_control.creator_sites values ($1)", [actor.trustedSiteId]);
  const service = await storageDeployment(
    { url, tls, provisioning: "create", connections: 2 },
    core.db,
    new Sealer(testKeys()),
  ).open!({ requireCaller: async () => actor, requireOperator: async () => actor });
  t.after(() => service.close?.());
  const api = Fastify();
  t.after(() => api.close());
  api.setErrorHandler((error, _request, reply) => {
    if (error instanceof ServiceError) return reply.status(error.status).send(error.toBody());
    throw error;
  });
  await service.routes(api);
  const status = (await api.inject(ADMIN)).json();
  assert.equal(status.state, "unavailable");
  assert.match(status.reason, /role provisioning/);
  const creation = await api.inject({
    method: "POST",
    url: WORKSPACES,
    payload: { creationKey: "wrong-mode", label: "Wrong mode" },
  });
  assert.equal(creation.statusCode, 503, creation.body);
  assert.match(creation.json().error.message, /role provisioning/);
  const id = randomUUID();
  const loginPath = `${ADMIN}/workspaces/${id}/logins`;
  for (const result of [
    await api.inject(loginPath),
    await api.inject({
      method: "PUT",
      url: loginPath,
      payload: { passwords: { model: "m", reader: "r", editor: "e" } },
    }),
  ]) {
    assert.equal(result.statusCode, 503, result.body);
    assert.match(result.json().error.message, /role provisioning/);
  }
  const purge = await api.inject({
    method: "DELETE",
    url: `${ADMIN}/workspaces/${id}`,
    payload: { confirm: id },
  });
  assert.equal(purge.statusCode, 503, purge.body);
  assert.match(purge.json().error.message, /role provisioning/);
  assert.equal((await db.query("select from storage_control.workspaces")).rowCount, 0);
});

/** Restore the v1 control layout and a representative recorded workspace (no credentials needed). */
async function legacyWorkspace(db: pg.Pool, id: string) {
  await installStorage(db, "create");
  await db.query(`drop table storage_control.login_requests;
    drop function storage_control.model_owner(uuid);
    drop function storage_control.workspace_current(int,int);
    alter table storage_control.workspaces drop column credential_version;
    alter table storage_control.installation drop column role_provisioning;
    update storage_control.installation set version = 1`);
  const namespace = `w_${id.replaceAll("-", "")}`;
  await db.query(
    `insert into storage_control.workspaces
    (id, namespace, model, reader, editor, credentials, journal_proof, home_deployment, home_site,
    owner_id, creator_id, creation_key, creation_digest, label)
    values ($1,$2,$3,$4,$5,'{}','','d','s',$6,$6,'existing','digest','Existing')`,
    [
      id,
      namespace,
      `${namespace}_model`,
      `${namespace}_reader`,
      `${namespace}_editor`,
      randomUUID(),
    ],
  );
}

test("v1 upgrades recognize existing service-created workspaces and refuse to reclassify them", async (t) => {
  const { db } = await storageDatabase(t);
  await legacyWorkspace(db, randomUUID());
  await assert.rejects(installStorage(db, "supplied", "supplied"), /requires create provisioning/);
  await installStorage(db, "create");
  await assertStorageReady(db, "create");
  assert.equal(
    (await db.query("select credential_version from storage_control.workspaces")).rows[0]
      ?.credential_version,
    0,
  );
});

test("a pilot with ambiguous ownership requires an explicit matching storage-init confirmation", async (t) => {
  const { db, url } = await storageDatabase(t);
  await legacyWorkspace(db, "1515586d-a832-8477-bfd0-1ab12ccb635e");
  await assert.rejects(installStorage(db, "create"), /--confirm-existing-role-provisioning/);
  await assert.rejects(installStorage(db, "supplied"), /--confirm-existing-role-provisioning/);
  await assert.rejects(installStorage(db, "supplied", "create"), /must match/);
  assert.deepEqual((await db.query("select * from storage_control.installation")).rows, [
    { version: 1 },
  ]);

  const bootstrap = join(process.env.TDAS_TEST_ROOT as string, `bootstrap-${randomUUID()}.json`);
  await writeFile(
    bootstrap,
    JSON.stringify({
      deployments: [{ id: "cloud", kind: "tableau-cloud", podOrigin: "https://t.example" }],
      firstSite: { deploymentId: "cloud", contentUrl: "alpha" },
      firstOperator: { deploymentId: "cloud", siteContentUrl: "alpha", username: "op" },
      publicOrigin: "https://service.test",
    }),
  );
  const initialized = spawnSync(
    process.execPath,
    [
      new URL("../src/main.ts", import.meta.url).pathname,
      "storage-init",
      "--confirm-existing-role-provisioning",
      "supplied",
    ],
    {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: process.env.TDAS_TEST_PG,
        BOOTSTRAP: bootstrap,
        SEALING_KEYS: sealingKeysEnv(testKeys()),
        STORAGE_DATABASE_URL: url.href,
        STORAGE_DATABASE_CA_CERT: caCert(),
        STORAGE_ROLE_PROVISIONING: "supplied",
      },
      encoding: "utf8",
    },
  );
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
  await assertStorageReady(db, "supplied");
  await assert.rejects(installStorage(db, "create", "create"), /role provisioning/);
});

test("concurrent initializers agree on one installed mode", async (t) => {
  const { db } = await storageDatabase(t);
  const modes = ["create", "supplied"] as const;
  const attempts = await Promise.allSettled(modes.map((mode) => installStorage(db, mode)));
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  for (const [i, mode] of modes.entries()) {
    if (attempts[i]?.status === "fulfilled") await assertStorageReady(db, mode);
    else await assert.rejects(assertStorageReady(db, mode), /role provisioning/);
  }
});

test("v2 upgrade installs model admission for existing scoped logins", async (t) => {
  const { db } = await storageDatabase(t);
  await installStorage(db);
  const model = `model_${randomUUID().replaceAll("-", "")}`;
  const workspace = randomUUID();
  const owner = randomUUID();
  await db.query(`create role ${identifier(model)} login;
    create role ${identifier(`${model}_r`)} login;
    create role ${identifier(`${model}_e`)} login`);
  await db.query(
    `insert into storage_control.workspaces
    (id, namespace, model, reader, editor, credentials, journal_proof, home_deployment, home_site,
      owner_id, creator_id, creation_key, creation_digest, label)
    values ($1,$2,$3,$4,$5,'{}','','d','s',$6,$6,'existing','digest','Existing')`,
    [workspace, `w_${workspace.replaceAll("-", "")}`, model, `${model}_r`, `${model}_e`, owner],
  );
  await db.query(
    `drop function storage_control.model_owner(uuid);
    drop function storage_control.workspace_current(int,int); update storage_control.installation set version=2`,
  );
  await assert.rejects(assertStorageReady(db), /version/);
  await installStorage(db);
  assert.equal(
    (
      await db.query(
        "select has_function_privilege($1, 'storage_control.model_owner(uuid)', 'execute') as allowed",
        [model],
      )
    ).rows[0].allowed,
    true,
  );
  for (const role of [model, `${model}_r`, `${model}_e`])
    assert.equal(
      (
        await db.query(
          "select has_function_privilege($1, 'storage_control.workspace_current(int,int)', 'execute') as allowed",
          [role],
        )
      ).rows[0].allowed,
      true,
    );
  assert.equal(
    (await db.query("select version from storage_control.installation")).rows[0].version,
    4,
  );
});

test("v3 upgrade preserves model admission and grants scoped revision checks", async (t) => {
  const { db } = await storageDatabase(t);
  await installStorage(db);
  await db.query(
    "drop function storage_control.workspace_current(int,int); update storage_control.installation set version=3",
  );
  await assert.rejects(assertStorageReady(db), /version/);
  await installStorage(db);
  await assertStorageReady(db);
  assert.equal(
    (await db.query("select version from storage_control.installation")).rows[0].version,
    4,
  );
  assert.equal(
    (
      await db.query(
        "select exists(select from pg_proc p, aclexplode(p.proacl) a where p.oid='storage_control.workspace_current(int,int)'::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE') as allowed",
      )
    ).rows[0].allowed,
    false,
  );
});
