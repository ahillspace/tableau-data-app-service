import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type pg from "pg";
import type { Principal } from "../../src/identity/types.ts";
import { Log } from "../../src/platform/log.ts";
import { Sealer } from "../../src/sealing/sealer.ts";
import {
  type HostCredential,
  type HostDispatch,
  HostError,
  type HostInventoryCheck,
  type StorageHost,
} from "../../src/storage/host.ts";
import { installStorage } from "../../src/storage/install.ts";
import { identifier, literal, storagePool } from "../../src/storage/postgres.ts";
import { StorageProvisioner } from "../../src/storage/provisioner.ts";
import { Registry, type StorageAuthorization } from "../../src/storage/registry.ts";
import { testKeys } from "./db.ts";
import { makeCertificates, startPostgres, stopPostgres } from "./postgres.ts";

export const sendDirectly: HostDispatch = (_inventory, send) => send();
export const readDirectly: HostInventoryCheck = (read) => read();

/** Only the host can create login roles. TDAS exercises the same SCRAM and TLS proof as production. */
export class SimulatedHost implements StorageHost {
  readonly #db: pg.Pool;
  readonly credentials = new Map<string, HostCredential>();
  readonly mutations: string[] = [];
  constructor(db: pg.Pool) {
    this.#db = db;
  }
  async readInventory() {
    return ["default", ...this.credentials.keys()];
  }
  async inventory(check: HostInventoryCheck) {
    return check(() => this.readInventory());
  }
  async inspect(name: string) {
    return this.credentials.get(name);
  }
  async create(name: string, dispatch: HostDispatch, check: HostInventoryCheck) {
    if (this.credentials.has(name)) throw new HostError("conflict");
    return dispatch(await this.inventory(check), async () => {
      this.mutations.push(`create:${name}`);
      const password = randomBytes(24).toString("base64url");
      const role = identifier(name);
      await this.#db.query(`create role ${role} login password ${literal(password)};
      grant ${role} to storage_owner with admin true, inherit true, set true;
      grant connect on database storage to ${role}`);
      const { rows } = await this.#db.query(
        "select oid::text as id from pg_roles where rolname=$1",
        [name],
      );
      const record = { id: rows[0].id as string, password };
      this.credentials.set(name, record);
      return record;
    });
  }
  async rotate(
    name: string,
    id: string,
    dispatch: HostDispatch = sendDirectly,
    check: HostInventoryCheck = readDirectly,
  ) {
    if (this.credentials.get(name)?.id !== id) throw new HostError("conflict");
    return dispatch(await this.inventory(check), async () => {
      this.mutations.push(`rotate:${name}`);
      const password = randomBytes(24).toString("base64url");
      await this.#db.query(`alter role ${identifier(name)} password ${literal(password)}`);
      const record = { id, password };
      this.credentials.set(name, record);
      return record;
    });
  }
  async destroy(
    name: string,
    id: string,
    dispatch: HostDispatch = sendDirectly,
    check: HostInventoryCheck = readDirectly,
  ) {
    if (this.credentials.get(name)?.id !== id) throw new HostError("conflict");
    return dispatch(await this.inventory(check), async () => {
      this.mutations.push(`destroy:${name}`);
      await this.#db.query(`revoke connect on database storage from ${identifier(name)};
      drop role ${identifier(name)}`);
      this.credentials.delete(name);
    });
  }
}

export async function storageHostHarness(t: TestContext, automated = true) {
  const root = await mkdtemp(join(tmpdir(), "tdas-automated-storage-"));
  makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
  const tls = { ca: await readFile(join(root, "ca.crt"), "utf8") };
  const server = await startPostgres(root, root, "test-host");
  const url = new URL(`postgresql://tdas:test-host@localhost:${server.port}/postgres`);
  const hostDb = storagePool(url.href, tls, 3);
  url.username = "storage_owner";
  url.password = "test-owner";
  url.pathname = "/storage";
  const pool = storagePool(url.href, tls, 5);
  t.after(async () => {
    await Promise.all([hostDb.end(), pool.end()]);
    await stopPostgres(server);
    await rm(root, { recursive: true, force: true });
  });
  await hostDb.query("create role storage_owner login password 'test-owner'");
  await hostDb.query("create database storage owner storage_owner");
  const binding = { appId: randomUUID(), addonId: randomUUID() };
  await installStorage(pool, "supplied", undefined, automated ? binding : undefined);
  const host = new SimulatedHost(hostDb);
  const sealer = new Sealer(testKeys());
  const authorization: StorageAuthorization = async (creator, _site, action) => action(creator);
  const registry = new Registry(pool, url, sealer, {
    tls,
    provisioning: "supplied",
    automation: binding,
    authorize: authorization,
  });
  const logs: string[] = [];
  const log = new Log((line) => logs.push(line));
  const worker = (authorize = authorization) =>
    new StorageProvisioner({ ...binding, pool, host, registry, authorization: authorize, log });
  const finish = async () => {
    // Each tick claims one host mutation or verifies the complete set, including across restarts.
    for (let step = 0; step < 4; step++) await worker().runOnce();
  };
  const actor: Principal = {
    kind: "app",
    identityId: randomUUID(),
    trustedSiteId: randomUUID(),
    identity: { deploymentId: "cloud", siteId: "site", userId: "author" },
    sessionId: randomUUID(),
    userName: "author",
    expiresAt: new Date(Date.now() + 60000),
    siteContentUrl: "site",
    location: { verified: true },
    appId: "app",
    attribution: {},
  };
  const operator: Principal = {
    ...actor,
    kind: "operator",
    appId: null,
    identityId: randomUUID(),
    identity: { ...actor.identity, userId: "operator" },
    userName: "operator",
    sessionId: randomUUID(),
  };
  return {
    pool,
    hostDb,
    url,
    tls,
    registry,
    sealer,
    host,
    binding,
    authorization,
    worker,
    finish,
    actor,
    operator,
    logs,
  };
}
