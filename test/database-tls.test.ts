/**
 * A managed PostgreSQL may present a self-signed certificate naming an internal host rather than
 * the address in its URL. TDAS verifies it only when the operator pins that certificate and names
 * the host it was issued to; every TDAS connection path honors the same two settings.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { admin } from "../src/admin/bin.ts";
import { openDatabase } from "../src/persistence/database.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { storageConfiguration } from "../src/storage/config.ts";
import { createStorageRuntime } from "../src/storage/service.ts";
import { sealingKeysEnv, testKeys } from "./support/db.ts";
import {
  type LocalPostgres,
  makeSelfSignedCertificate,
  startPostgres,
  stopPostgres,
} from "./support/postgres.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const ISSUED = "db-1.internal.example";
const WRONG = "db-2.internal.example";
const PROVISIONER_PASSWORD = "synthetic-provisioner-secret";

function run(role: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [MAIN, role], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  return new Promise<{ code: number | null; output: string }>((resolve) =>
    child.once("exit", (code) => resolve({ code, output })),
  );
}

describe("PostgreSQL TLS with a pinned certificate and server name", () => {
  let root = "";
  let server: LocalPostgres | undefined;
  let certificate = "";
  let coreUrl = "";
  let storageUrl = "";
  let env: Record<string, string> = {};

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tdas-tls-name-"));
    makeSelfSignedCertificate(root, ISSUED);
    certificate = join(root, "server.crt");
    server = await startPostgres(root, root);
    const superuser = new pg.Client({
      connectionString: `postgresql://tdas@127.0.0.1:${server.port}/postgres`,
      ssl: {
        ca: readFileSync(certificate, "utf8"),
        checkServerIdentity: () => undefined,
      },
    });
    await superuser.connect();
    await superuser.query("create database core");
    await superuser.query("create role provisioner login createrole");
    await superuser.query("create database storage owner provisioner");
    await superuser.end();
    coreUrl = `postgresql://tdas@127.0.0.1:${server.port}/core`;
    storageUrl = `postgresql://provisioner:${PROVISIONER_PASSWORD}@127.0.0.1:${server.port}/storage`;
    const bootstrap = join(root, "bootstrap.json");
    writeFileSync(
      bootstrap,
      JSON.stringify({
        deployments: [{ id: "cloud-test", kind: "tableau-cloud", podOrigin: "https://t.example" }],
        firstSite: { deploymentId: "cloud-test", contentUrl: "alpha" },
        firstOperator: { deploymentId: "cloud-test", siteContentUrl: "alpha", username: "op" },
        publicOrigin: "https://service.test",
      }),
    );
    env = {
      DATABASE_URL: coreUrl,
      DATABASE_CA_CERT: certificate,
      SEALING_KEYS: sealingKeysEnv(testKeys()),
      BOOTSTRAP: bootstrap,
    };
  });
  after(async () => {
    await stopPostgres(server);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("the pool verifies the pinned certificate against the configured server name", async () => {
    const attempt = async (tls: { ca?: string; serverName?: string }) => {
      const { db, pool } = openDatabase({ url: coreUrl, tls, applicationName: "tls-test" });
      try {
        return await pool.query("select 1 as ok");
      } finally {
        await db.destroy();
      }
    };
    const ca = readFileSync(certificate, "utf8");
    await assert.rejects(attempt({}), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    await assert.rejects(attempt({ ca }), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    await assert.rejects(attempt({ ca, serverName: WRONG }), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    await assert.rejects(attempt({ serverName: ISSUED }), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    assert.equal((await attempt({ ca, serverName: ISSUED })).rows[0]?.ok, 1);
  });

  test("migrate and tdas-admin use DATABASE_TLS_SERVER_NAME", async () => {
    const refused = await run("migrate", env);
    assert.equal(refused.code, 1, refused.output);
    const wrong = await run("migrate", { ...env, DATABASE_TLS_SERVER_NAME: WRONG });
    assert.equal(wrong.code, 1, wrong.output);
    const migrated = await run("migrate", { ...env, DATABASE_TLS_SERVER_NAME: ISSUED });
    assert.equal(migrated.code, 0, migrated.output);
    assert.match(migrated.output, /migrations complete/);

    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    assert.notEqual(await admin(["reseal"], env, io), 0);
    lines.length = 0;
    assert.equal(await admin(["reseal"], { ...env, DATABASE_TLS_SERVER_NAME: ISSUED }, io), 0);
    assert.deepEqual(JSON.parse(lines[0] as string), { resealed: 0, remaining: 0 });
  });

  test("storage-init and the Storage pools use STORAGE_DATABASE_TLS_SERVER_NAME", async () => {
    const storageEnv = {
      ...env,
      DATABASE_TLS_SERVER_NAME: ISSUED,
      STORAGE_DATABASE_URL: storageUrl,
      STORAGE_DATABASE_CA_CERT: certificate,
    };
    const refused = await run("storage-init", storageEnv);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.output, /storage-init-failed/);
    const wrong = await run("storage-init", {
      ...storageEnv,
      STORAGE_DATABASE_TLS_SERVER_NAME: WRONG,
    });
    assert.equal(wrong.code, 1, wrong.output);
    const initialized = await run("storage-init", {
      ...storageEnv,
      STORAGE_DATABASE_TLS_SERVER_NAME: ISSUED,
    });
    assert.equal(initialized.code, 0, initialized.output);
    assert.match(initialized.output, /Storage initialized/);
    for (const result of [refused, wrong, initialized])
      assert.doesNotMatch(result.output, new RegExp(PROVISIONER_PASSWORD));

    const config = storageConfiguration(
      { ...storageEnv, STORAGE_DATABASE_TLS_SERVER_NAME: ISSUED },
      coreUrl,
    );
    assert.ok(config && "url" in config);
    const runtime = createStorageRuntime(config, new Sealer(testKeys()));
    try {
      assert.equal(
        (await runtime.pool.query("select current_user as name")).rows[0]?.name,
        "provisioner",
      );
      const login = await runtime.scopes.withPool("provisioner", storageUrl, async (pool) => {
        return (await pool.query("select session_user as name")).rows[0]?.name;
      });
      assert.equal(login, "provisioner");
    } finally {
      await Promise.all([runtime.scopes.close(), runtime.pool.end()]);
    }
  });
});
