import { execFile } from "node:child_process";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
import { sameSecret } from "../platform/secrets.ts";
import { databaseIdentity, type HerokuAutomation } from "./config.ts";
import {
  type HostCredential,
  type HostDispatch,
  HostError,
  type HostInventoryCheck,
  hostRoleId,
  type StorageHost,
} from "./host.ts";

const execute = promisify(execFile);
const READ_TIMEOUT_MS = 25_000;
// A mutation can run four CLI commands including its postcheck. Leave time for
// the worker to settle its intent before PostgreSQL's 60-second idle timeout.
const MUTATION_TIMEOUT_MS = 35_000;
const addon = z.object({
  id: z.string(),
  app: z.object({ id: z.string(), name: z.string().regex(/^[a-z][a-z0-9-]{1,28}[a-z0-9]$/) }),
  plan: z.object({
    name: z.string().regex(/^heroku-postgresql:(?:standard|premium|private|shield)-(?:x?l-)?\d+$/),
  }),
  state: z.literal("provisioned"),
});

type Command = "pg:credentials" | `pg:credentials:${"url" | "create" | "rotate" | "destroy"}`;
type Run = (command: Command, ...args: string[]) => Promise<string>;

function requireWorkspaceLogin(name: string) {
  if (!/^w_[0-9a-f]{32}_(?:model|reader|editor)$/.test(name)) throw new HostError("conflict");
}

// The classic CLI has no JSON credentials output. Its --no-wrap flag can truncate
// the longest name. Reject any unrecognized or rotating row rather than undercount.
async function credentials(run: Run): Promise<Map<string, boolean>> {
  const [header, rule, ...rows] = (await run("pg:credentials")).trim().split(/\r?\n/);
  if (
    !header ||
    !/^Credential\s+State$/.test(header.trim()) ||
    !rule ||
    !/^[-─]+$/.test(rule.trim())
  )
    throw new HostError("unavailable");
  const entries = new Map<string, boolean>();
  let current: string | undefined;
  for (const row of rows) {
    const line = row.trim();
    if (!line) continue;
    if (current && /^[├└]─ as .+$/.test(line)) {
      entries.set(current, true);
      continue;
    }
    current = /^([A-Za-z0-9_-]{1,50})\s+active$/.exec(line)?.[1];
    if (!current || entries.has(current)) throw new HostError("unavailable");
    entries.set(current, false);
  }
  if (!entries.has("default")) throw new HostError("unavailable");
  return entries;
}

/** Worker-only adapter for classic Heroku Postgres. The installation pins both UUIDs. */
export class HerokuStorageHost implements StorageHost {
  readonly #config: HerokuAutomation;
  readonly #url: URL;
  readonly #pool: pg.Pool;
  readonly #fetch: typeof fetch;

  constructor(config: HerokuAutomation, url: URL, pool: pg.Pool, fetch: typeof globalThis.fetch) {
    this.#config = config;
    this.#url = url;
    this.#pool = pool;
    this.#fetch = fetch;
  }

  async #onHost<T>(timeoutMs: number, work: (run: Run) => Promise<T>): Promise<T> {
    const { appId, addonId, token } = this.#config;
    const signal = AbortSignal.timeout(timeoutMs);
    let dispatched = false;
    try {
      let response: Response;
      try {
        response = await this.#fetch(`https://api.heroku.com/addons/${addonId}`, {
          headers: {
            Accept: "application/vnd.heroku+json; version=3",
            Authorization: `Bearer ${token}`,
          },
          redirect: "error",
          signal,
        });
      } catch {
        // This read-only lookup cannot dispatch a credential mutation.
        throw new HostError("unavailable");
      }
      if (response.status !== 200) throw new HostError("unavailable");
      const target = addon.parse(await response.json());
      if (target.id !== addonId || target.app.id !== appId) throw new HostError("conflict");
      // Heroku's attachment resolver takes an app name. Obtain it only from the
      // UUID-bound resource and always pass the immutable database ID as well.
      const app = target.app.name;

      // The CLI initializes Git and caches under HOME. Give it a private empty home,
      // no inherited plugins, endpoint overrides, debug flags or other service secrets.
      await using directory = await mkdtempDisposable(join(tmpdir(), "tdas-heroku-"));
      const run: Run = async (command, ...args) => {
        signal.throwIfAborted();
        if (command !== "pg:credentials" && command !== "pg:credentials:url") dispatched = true;
        if (command === "pg:credentials:rotate" || command === "pg:credentials:destroy")
          args.push("--confirm", app);
        const { stdout } = await execute("heroku", [command, addonId, ...args, "--app", app], {
          cwd: directory.path,
          env: {
            PATH: process.env.PATH,
            HOME: directory.path,
            NODE_COMPILE_CACHE: join(directory.path, "node-cache"),
            HEROKU_API_KEY: token,
            HEROKU_DISABLE_AUTOUPDATE: "1",
            HEROKU_SKIP_NEW_VERSION_CHECK: "1",
            DISABLE_TELEMETRY: "true",
            NO_COLOR: "1",
            CI: "1",
          },
          signal,
          killSignal: "SIGKILL",
          maxBuffer: 128 * 1024,
        });
        return stdout;
      };
      return await work(run);
    } catch (error) {
      // A failed CLI invocation or an incomplete postcheck can follow a successful mutation.
      if (dispatched) throw new HostError("unknown");
      if (error instanceof HostError || error instanceof ServiceError) throw error;
      throw new HostError("unavailable");
    }
  }

  async #password(run: Run, name: string): Promise<string> {
    const output = await run("pg:credentials:url", "--name", name);
    const lines = output.trim().split(/\r?\n/);
    const value = lines.at(-1)?.trim();
    if (
      lines[0] !== `Connection information for ${name} credential.` ||
      lines.at(-2) !== "Connection URL:" ||
      !value
    )
      throw new HostError("unavailable");
    const url = new URL(value);
    const expected = name === "default" ? decodeURIComponent(this.#url.username) : name;
    if (
      url.protocol !== "postgres:" ||
      !url.hostname ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.search ||
      url.hash ||
      !url.password ||
      decodeURIComponent(url.username) !== expected ||
      databaseIdentity(url.href) !== databaseIdentity(this.#url.href)
    )
      throw new HostError("conflict");
    return decodeURIComponent(url.password);
  }

  async #verifyOwner(run: Run) {
    const owner = await this.#password(run, "default");
    if (!sameSecret(owner, decodeURIComponent(this.#url.password))) throw new HostError("conflict");
  }

  async #inventory(run: Run, check: HostInventoryCheck) {
    await this.#verifyOwner(run);
    let inventory: Map<string, boolean> | undefined;
    await check(async () => {
      inventory = await credentials(run);
      return [...inventory.keys()];
    });
    if (!inventory) throw new HostError("unavailable");
    return inventory;
  }

  async #read(run: Run, name: string, expectedId?: string): Promise<HostCredential> {
    const password = await this.#password(run, name);
    const id = await hostRoleId(this.#pool, name, expectedId);
    if (!id) throw new HostError("conflict");
    return { id, password };
  }

  async inventory(check: HostInventoryCheck): Promise<string[]> {
    return this.#onHost(READ_TIMEOUT_MS, async (run) => {
      await this.#verifyOwner(run);
      return check(async () => [...(await credentials(run)).keys()]);
    });
  }

  async inspect(name: string, check: HostInventoryCheck): Promise<HostCredential | undefined> {
    requireWorkspaceLogin(name);
    return this.#onHost(READ_TIMEOUT_MS, async (run) => {
      const id = await hostRoleId(this.#pool, name);
      if (id) return this.#read(run, name, id);
      if ((await this.#inventory(run, check)).has(name)) throw new HostError("conflict");
      return undefined;
    });
  }

  async create(
    name: string,
    dispatch: HostDispatch,
    check: HostInventoryCheck,
  ): Promise<HostCredential> {
    requireWorkspaceLogin(name);
    return this.#onHost(MUTATION_TIMEOUT_MS, async (run) => {
      await this.#verifyOwner(run);
      const inventory = await check(async () => [...(await credentials(run)).keys()]);
      if (inventory.includes(name) || (await hostRoleId(this.#pool, name)))
        throw new HostError("conflict");
      await dispatch(inventory, () => run("pg:credentials:create", "--name", name));
      return this.#read(run, name);
    });
  }

  async #owned(run: Run, name: string, expectedId: string, check: HostInventoryCheck) {
    if (!expectedId) throw new HostError("conflict");
    const inventory = await this.#inventory(run, check);
    const id = await hostRoleId(this.#pool, name, expectedId);
    if (inventory.get(name) || inventory.has(name) !== Boolean(id)) throw new HostError("conflict");
    return id ? [...inventory.keys()] : undefined;
  }

  async rotate(
    name: string,
    expectedId: string,
    dispatch: HostDispatch,
    check: HostInventoryCheck,
  ): Promise<HostCredential> {
    requireWorkspaceLogin(name);
    return this.#onHost(MUTATION_TIMEOUT_MS, async (run) => {
      const inventory = await this.#owned(run, name, expectedId, check);
      if (!inventory) throw new HostError("conflict");
      await dispatch(inventory, () => run("pg:credentials:rotate", "--name", name, "--force"));
      return this.#read(run, name, expectedId);
    });
  }

  async destroy(
    name: string,
    expectedId: string,
    dispatch: HostDispatch,
    check: HostInventoryCheck,
  ): Promise<void> {
    requireWorkspaceLogin(name);
    await this.#onHost(MUTATION_TIMEOUT_MS, async (run) => {
      const inventory = await this.#owned(run, name, expectedId, check);
      if (!inventory) return;
      await dispatch(inventory, () => run("pg:credentials:destroy", "--name", name));
      if (
        (await check(async () => [...(await credentials(run)).keys()])).includes(name) ||
        (await hostRoleId(this.#pool, name, expectedId))
      )
        throw new HostError("unknown");
    });
  }
}
