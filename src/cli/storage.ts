import { isUtf8 } from "node:buffer";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { inexactJsonIntegers } from "../platform/json-integers.ts";
import { hashToken, randomToken } from "../platform/secrets.ts";
import { canonicalOrigin } from "../platform/settings.ts";
import {
  ApiError,
  type CliDeps,
  type Client,
  type Options,
  serviceOrigin,
  signedIn,
  UsageError,
} from "./auth.ts";
import { readSecret } from "./secret-input.ts";

export const storageUsage = `Storage authoring (tdas login --viewer):
  storage create --name <label> [--restart <generation>]  Create or resume using tdas-storage.json
                                                            Restart a canceled or expired request after cleanup
  storage list
  storage show
  storage rename --name <label>
  storage archive|unarchive
  storage migrate --file <sql> [--migration-id <id>] [--predecessor <revision>]
  storage query --file <sql> [--values <json-array>]
  storage schema [--output <file> | --describe]
  storage graphql --file <document> [--variables <json-object>] [--operation-name <name>]
  storage identities --username <username>
  storage access --file <json>                             Set sharing with the current access version

  Workspace commands use tdas-storage.json by default. Use --config <file> or --workspace <id>.

Storage operations (tdas login):
  storage status
  storage logins <workspaceId>                             Show required host login names
  storage set-logins <workspaceId>                         Enroll or refresh three login URLs on piped stdin
  storage rotate-logins <workspaceId> --confirm <workspaceId> --revision <revision>
  storage cancel-logins <requestId> --confirm <requestId> --revision <revision>
  storage retry-logins <id> --confirm <id> --revision <revision>
  Use the revision reviewed in storage status. Reconcile outstanding host calls before retrying.
  storage enable|disable <siteId>
  storage suspend|resume|retire <workspaceId>
  storage purge <workspaceId> --confirm <workspaceId>
  storage transfer <workspaceId> <identityId>`;

const configName = "tdas-storage.json";
const storage = "/v1/storage/workspaces";
const admin = "/v1/admin/storage";
const workspaceUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const createWaitMs = 2 * 60_000;

type Creation = { label: string; key: string; creator: string };
type Logins = { model: string; reader: string; editor: string };
const ROLES = ["model", "reader", "editor"] as const;
type Config = {
  service: string;
  workspaceId?: string;
  roles?: { reader: string; editor: string };
  creation?: Creation;
};

type Workspace = {
  id: string;
  label: string;
  revision: number;
  roles?: Config["roles"];
  migrations?: { id: string; predecessor: number }[];
};
type WorkspaceResponse = { workspace: Workspace };
type Pending = { request: { id: string; state: string; retryAfterSeconds?: number } };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new UsageError(`Missing ${what}`);
  return value;
}

function workspaceLabel(value: string | undefined): string {
  const label = need(value?.trim(), "--name");
  if (label.length > 200) throw new UsageError("--name accepts up to 200 characters");
  return label;
}

function positiveInteger(value: string | undefined, option: string) {
  if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647)
    throw new UsageError(`--${option} requires a positive integer`);
  return Number(value);
}

function pathId(value: string): string {
  if (value === "." || value === "..") throw new UsageError("Invalid Storage ID");
  return encodeURIComponent(value);
}

function json(value: string, what: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new UsageError(`${what} is not valid JSON`);
  }
}

function finiteJsonNumbers(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (value !== null && typeof value === "object")
    return Object.values(value).every(finiteJsonNumbers);
  return true;
}

async function readConfig(file: string, optional: boolean): Promise<Config | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = json(text, file);
  if (!object(value) || typeof value.service !== "string")
    throw new UsageError(`Invalid Storage workspace config in ${file}`);
  const service = canonicalOrigin(value.service);
  if (
    !service ||
    (value.workspaceId !== undefined &&
      (typeof value.workspaceId !== "string" || !value.workspaceId)) ||
    (value.creation !== undefined &&
      (!object(value.creation) ||
        typeof value.creation.label !== "string" ||
        typeof value.creation.key !== "string" ||
        typeof value.creation.creator !== "string")) ||
    (!value.workspaceId && !value.creation)
  )
    throw new UsageError(`Invalid Storage workspace config in ${file}`);
  return { ...(value as Config), service };
}

function fileError(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

async function sameFile(left: string, right: string) {
  const [a, b] = await Promise.all([lstat(left, { bigint: true }), lstat(right, { bigint: true })]);
  return a.dev === b.dev && a.ino === b.ino;
}

// A nonempty directory can be installed by rename but cannot be replaced by
// another writer. Only remove the unique owner's files, even during recovery.
async function releaseConfig(file: string, owner: string, published: boolean) {
  let saved: string | undefined;
  const previous = join(owner, "previous");
  if (!published) {
    try {
      await link(previous, file);
    } catch (error) {
      if (fileError(error) === "EEXIST") {
        // A recovery that exited after the link already restored this file.
        if (!(await sameFile(previous, file))) {
          // A checkout won. Preserve both versions if the displaced file was
          // itself a replacement, or a process died before checking it.
          saved = await mkdtemp(join(dirname(file), ".tdas-recovered-"));
          await rename(previous, join(saved, configName));
        }
      } else if (fileError(error) !== "ENOENT") throw error;
    }
  }
  await rm(previous, { force: true });
  await rm(join(owner, "next"), { force: true });
  try {
    await rmdir(owner);
  } catch (error) {
    if (fileError(error) !== "ENOENT") throw error;
  }
  try {
    await rmdir(dirname(owner));
  } catch (error) {
    if (fileError(error) !== "ENOENT" && fileError(error) !== "ENOTEMPTY") throw error;
  }
  if (saved)
    throw new Error(
      `Storage config changed. Kept ${file} and saved its previous contents in ${saved}`,
    );
}

async function recoverConfig(file: string, owner: string) {
  if (!(await lstat(dirname(owner))).isDirectory() || !(await lstat(owner)).isDirectory())
    throw new Error(`Invalid Storage update in ${owner}`);
  // A process can exit after publication but before lock cleanup.
  let published = false;
  try {
    published = await sameFile(join(owner, "next"), file);
  } catch (error) {
    if (fileError(error) !== "ENOENT") throw error;
  }
  await releaseConfig(file, owner, published);
}

async function waitForConfig(file: string) {
  const lock = `${file}.attaching`;
  const deadline = performance.now() + 5000;
  for (;;) {
    let name: string | undefined;
    try {
      [name] = await readdir(lock);
    } catch (error) {
      if (fileError(error) === "ENOENT") return;
      throw error;
    }
    if (!name) return;
    const pid = /^(\d+)-[\w-]{43}$/.exec(name)?.[1];
    if (!pid) throw new Error(`Unexpected contents in ${lock}`);
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if (fileError(error) !== "ESRCH") throw error;
      try {
        await recoverConfig(file, join(lock, name));
      } catch (error) {
        // Another creator can recover the same interrupted write first.
        if (fileError(error) !== "ENOENT") throw error;
      }
      return;
    }
    if (performance.now() > deadline) throw new Error(`Another process is updating ${file}`);
    await wait(15);
  }
}

// A missing config can be temporarily displaced during publication. Confirm
// absence under the writer lock before selecting a service or creating a key.
async function projectCreationConfig(file: string, update?: { config: Config; expected?: Config }) {
  if (!update) {
    const existing = await readConfig(file, true);
    if (existing) return existing;
  }
  const staging = await mkdtemp(join(dirname(file), ".tdas-storage-"));
  const lock = `${file}.attaching`;
  const name = `${process.pid}-${randomToken()}`;
  const owner = join(lock, name);
  try {
    await mkdir(join(staging, name));
    if (update)
      await writeFile(join(staging, name, "next"), `${JSON.stringify(update.config, null, 2)}\n`, {
        mode: 0o600,
      });
    for (;;) {
      try {
        await rename(staging, lock);
        break;
      } catch (error) {
        if (fileError(error) !== "ENOTEMPTY" && fileError(error) !== "EEXIST") throw error;
        await waitForConfig(file);
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  let published = false;
  try {
    const current = await readConfig(file, !update?.expected);
    if (!update) return current;
    const { config, expected } = update;
    if (current && (!expected || isDeepStrictEqual(current, config))) return current;
    if (expected) {
      const changed = new UsageError(
        `The Storage workspace setup in ${file} changed while waiting`,
      );
      if (!isDeepStrictEqual(current, expected)) throw changed;
      // Validate the actual file moved aside, then publish without replacing
      // anything that appeared at the project path since the move.
      const previous = join(owner, "previous");
      await rename(file, previous);
      if (!isDeepStrictEqual(await readConfig(previous, false), current)) throw changed;
    }
    await link(join(owner, "next"), file);
    published = true;
    return config;
  } finally {
    await releaseConfig(file, owner, published);
  }
}

/** Each URL names its login; only the passwords travel, matched to the logins TDAS named. */
function suppliedPasswords(text: string, logins: Logins): Logins {
  const passwords: Partial<Logins> = {};
  for (const line of text.split(/\r?\n/).map((value) => value.trim())) {
    if (!line) continue;
    let url: URL;
    try {
      url = new URL(line);
      if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("Not PostgreSQL");
    } catch {
      throw new UsageError("Each input line must be a PostgreSQL connection URL");
    }
    const user = decodeURIComponent(url.username);
    const kind = ROLES.find((role) => logins[role] === user);
    if (!kind) throw new UsageError("A URL does not name one of this workspace's logins");
    if (passwords[kind]) throw new UsageError(`The ${kind} login is given twice`);
    if (!url.password) throw new UsageError(`The ${kind} login URL has no password`);
    passwords[kind] = decodeURIComponent(url.password);
  }
  const missing = ROLES.filter((role) => !passwords[role]);
  if (missing.length)
    throw new UsageError(`set-logins needs URLs for the ${missing.join(", ")} login`);
  return passwords as Logins;
}

function shellArgument(value: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
}

async function requestWorkspace(
  deps: CliDeps,
  client: Client,
  file: string,
  creation: Creation,
  restartGeneration: number | undefined,
) {
  const input = { label: creation.label, creationKey: creation.key };
  const config = file === configName ? "" : ` --config ${shellArgument(file)}`;
  // Replay the same installation even if the project-local bin directory is off PATH.
  const cli = `${process.platform === "win32" ? "& " : ""}${shellArgument(process.execPath)} ${shellArgument(process.argv[1]!)}`;
  const resume = `${cli} storage create --name ${shellArgument(creation.label)}${config} --service ${shellArgument(client.origin)}`;
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const deadline = performance.now() + createWaitMs;
  const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(createWaitMs)]);
  process.once("SIGINT", stop);
  let pending: string | undefined;
  try {
    for (;;) {
      const result = await client.call<WorkspaceResponse | Pending>(
        "POST",
        storage,
        restartGeneration && !pending ? { ...input, restartGeneration } : input,
        signal,
      );
      const id = "request" in result ? result.request.id : result.workspace.id;
      if (!workspaceUuid.test(id) || (pending && pending !== id))
        throw new Error("Storage returned an unexpected workspace ID");
      if ("workspace" in result) return result;
      const { state, retryAfterSeconds } = result.request;
      if (state === "awaiting-logins" && !pending)
        return {
          request: { id, state },
          next: "Give the request ID to your Storage operator. Repeat this command after the operator enrolls the logins.",
        };
      if (!retryAfterSeconds || !Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds < 1)
        throw new Error("Storage did not provide a valid retry interval");
      if (!pending) deps.err(`Waiting for Storage request ${id}`);
      pending = id;
      if (retryAfterSeconds * 1000 >= deadline - performance.now())
        throw new Error("Storage needs more time to prepare the workspace");
      await wait(retryAfterSeconds * 1000, undefined, { signal });
    }
  } catch (error) {
    const retry =
      restartGeneration && !pending ? `${resume} --restart ${restartGeneration}` : resume;
    if (error instanceof ApiError) {
      const detail = object(error.body) && object(error.body.error) ? error.body.error : undefined;
      const generation = detail?.restartGeneration;
      if (
        (detail?.code === "storage-request-expired" ||
          detail?.code === "storage-request-canceled") &&
        typeof generation === "number" &&
        Number.isSafeInteger(generation) &&
        generation > 0
      )
        deps.err(
          `After cleanup, start a fresh request from this directory with ${resume} --restart ${generation}`,
        );
      if (error.status === 401)
        deps.err(`After signing in, resume from this directory with ${retry}`);
    } else {
      deps.err(`Resume from this directory with ${retry}`);
      if (interrupt.signal.aborted) throw new Error("Stopped waiting for Storage");
      if (signal.aborted) throw new Error("Timed out waiting for Storage");
    }
    throw error;
  } finally {
    process.off("SIGINT", stop);
  }
}

async function createWorkspace(
  deps: CliDeps,
  client: Client,
  file: string,
  existing: Config | undefined,
  label: string,
  restartGeneration: number | undefined,
) {
  if (restartGeneration && (!existing?.creation || existing.workspaceId))
    throw new UsageError("--restart requires a saved pending request");
  const { identity } = await client.call<{
    identity: { deploymentId: string; siteId: string; userId: string };
  }>("GET", "/v1/session");
  const creator = hashToken(
    JSON.stringify([identity.deploymentId, identity.siteId, identity.userId]),
  );
  let config = existing;
  if (!config) {
    const proposed = {
      service: client.origin,
      creation: { label, key: `create-${randomToken()}`, creator },
    };
    // Persist the key before the request so a lost response can be recovered from this directory.
    config = await projectCreationConfig(file, { config: proposed });
  }
  const creation = config?.creation;
  if (
    config?.service !== client.origin ||
    creation?.label !== label ||
    creation.creator !== creator
  )
    throw new UsageError(`There is already a different Storage workspace setup in ${file}`);
  await mkdir(join(dirname(file), "migrations"), { recursive: true });

  const result = await requestWorkspace(deps, client, file, creation, restartGeneration);
  if ("request" in result) return result;
  const { id, roles } = result.workspace;
  if (config.workspaceId && config.workspaceId !== id)
    throw new Error("The creation result did not match the workspace in the local config");
  await projectCreationConfig(file, {
    config: { ...config, workspaceId: id, ...(roles ? { roles } : {}) },
    expected: config,
  });
  return result;
}

async function migrate(
  client: Client,
  path: string,
  file: string,
  options: Options,
): Promise<unknown> {
  const id = options.get("migration-id")?.at(-1) ?? basename(file, extname(file));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id))
    throw new UsageError(
      "Use --migration-id with 1 to 128 letters, digits, dots, underscores or hyphens, starting with a letter or digit",
    );
  const specified = options.get("predecessor")?.at(-1);
  const bytes = await readFile(file);
  if (!isUtf8(bytes)) throw new UsageError("Migration SQL must be valid UTF-8");
  const sql = bytes.toString("utf8");
  let predecessor: number;
  if (specified !== undefined) {
    predecessor = Number(specified);
    if (!/^\d+$/.test(specified) || !Number.isSafeInteger(predecessor))
      throw new UsageError("--predecessor requires a nonnegative integer");
  } else {
    const { workspace } = await client.call<WorkspaceResponse>("GET", path);
    predecessor =
      workspace.migrations?.find((migration) => migration.id === id)?.predecessor ??
      workspace.revision;
  }
  return client.call("POST", `${path}/migrations`, { id, predecessor, sql });
}

const loginOperations = new Map([
  ["rotate-logins", "rotate"],
  ["retry-logins", "retry"],
  ["cancel-logins", "cancel"],
]);
const adminActions = new Set([
  ...loginOperations.keys(),
  "status",
  "logins",
  "set-logins",
  "enable",
  "disable",
  "suspend",
  "resume",
  "retire",
  "purge",
  "transfer",
]);
const viewerActions = new Set([
  "create",
  "list",
  "show",
  "rename",
  "archive",
  "unarchive",
  "migrate",
  "query",
  "schema",
  "graphql",
  "identities",
  "access",
]);

async function adminCommand(
  deps: CliDeps,
  client: Client,
  action: string,
  [first, second, extra]: string[],
  confirmation?: string,
  revision?: string,
) {
  if (extra !== undefined || (second !== undefined && action !== "transfer"))
    throw new UsageError("Unexpected Storage operator arguments");
  if (action === "status") {
    if (first !== undefined) throw new UsageError("storage status takes no arguments");
    return client.call("GET", admin);
  }
  if (action === "enable" || action === "disable") {
    return client.call("PUT", `${admin}/sites/${pathId(need(first, "site ID"))}`, {
      enabled: action === "enable",
    });
  }
  const path = `${admin}/workspaces/${pathId(need(first, "workspace ID"))}`;
  const operation = loginOperations.get(action);
  if (action === "logins" || action === "set-logins" || operation) {
    if (!first || !workspaceUuid.test(first))
      throw new UsageError("Storage login commands require a workspace UUID");
    const target = `${path}/logins`;
    if (operation) {
      if (confirmation !== first)
        throw new UsageError(`${action} requires --confirm with the same ID`);
      return client.call("POST", `${target}/${operation}`, {
        confirm: confirmation,
        revision: positiveInteger(revision, "revision"),
      });
    }
    const info = await client.call<{ logins: Logins }>("GET", target);
    if (action === "logins") return info;
    if ((deps.secretInput?.stdin ?? process.stdin).isTTY)
      throw new UsageError("set-logins reads the three login URLs from piped stdin");
    const text = await readSecret(new Map(), deps.err, deps.secretInput);
    return client.call("PUT", target, { passwords: suppliedPasswords(text ?? "", info.logins) });
  }
  if (action === "purge") {
    if (confirmation !== first)
      throw new UsageError("Purging workspace data requires --confirm with the same workspace ID");
    return client.call("DELETE", path, { confirm: confirmation });
  }
  if (action === "transfer")
    return client.call("PATCH", path, { ownerId: need(second, "identity ID") });
  const state = action === "suspend" ? "suspended" : action === "resume" ? "active" : "retired";
  return client.call("PATCH", path, { state });
}

export async function storageCommand(
  deps: CliDeps,
  action: string | undefined,
  args: string[],
  options: Options,
): Promise<void> {
  const print = (value: unknown) => deps.out(JSON.stringify(value, null, 2));
  if (!action) throw new UsageError("Choose a Storage command");
  if (adminActions.has(action)) {
    if (options.has("viewer"))
      throw new UsageError("This Storage command requires operator sign-in");
    for (const name of options.keys()) {
      if (
        name !== "service" &&
        name !== "operator" &&
        !(loginOperations.has(action) && name === "revision") &&
        !((action === "purge" || loginOperations.has(action)) && name === "confirm")
      )
        throw new UsageError(`--${name} is not an option for this Storage operator command`);
    }
    return print(
      await adminCommand(
        deps,
        await signedIn(deps, options),
        action,
        args,
        options.get("confirm")?.at(-1),
        options.get("revision")?.at(-1),
      ),
    );
  }
  if (!viewerActions.has(action)) throw new UsageError(`Unknown Storage command: ${action}`);
  if (options.has("operator")) throw new UsageError("This Storage command requires viewer sign-in");
  if (args.length) throw new UsageError(`Unexpected Storage argument: ${args[0]}`);
  if (action === "migrate" || action === "query" || action === "graphql") {
    const allowed = ["service", "viewer", "workspace", "config", "file"];
    if (action === "migrate") allowed.push("migration-id", "predecessor");
    else if (action === "query") allowed.push("values");
    else allowed.push("variables", "operation-name");
    for (const name of options.keys()) {
      if (!allowed.includes(name))
        throw new UsageError(`--${name} is not an option for storage ${action}`);
    }
  }
  const flag = (name: string) => options.get(name)?.at(-1);
  const file = flag("config") ?? configName;
  const id = flag("workspace");
  if (id && (action === "create" || action === "list" || options.has("config")))
    throw new UsageError("--workspace selects an existing workspace in place of the config");
  if (action === "list" && !options.has("config"))
    return print(await (await signedIn(deps, options, "viewer")).call("GET", storage));
  const config = id
    ? undefined
    : action === "create"
      ? await projectCreationConfig(file)
      : await readConfig(file, !options.has("config"));
  const origin = await serviceOrigin(deps, options, "viewer", config?.service);
  if (config && config.service !== origin)
    throw new UsageError(`${file} selects the service ${config.service}`);
  const client = await signedIn(deps, options, "viewer", origin);
  if (action === "create")
    return print(
      await createWorkspace(
        deps,
        client,
        file,
        config,
        workspaceLabel(flag("name")),
        options.has("restart") ? positiveInteger(flag("restart"), "restart") : undefined,
      ),
    );
  if (action === "list") return print(await client.call("GET", storage));
  const workspace = id ?? config?.workspaceId;
  if (!workspace)
    throw new UsageError("Select a workspace with --workspace or run tdas storage create");
  const path = `${storage}/${pathId(workspace)}`;
  const inputFile = () => need(flag("file"), "--file");
  switch (action) {
    case "show":
      return print(await client.call("GET", path));
    case "rename":
      return print(await client.call("PATCH", path, { label: workspaceLabel(flag("name")) }));
    case "archive":
    case "unarchive":
      return print(
        await client.call("PATCH", path, {
          state: action === "archive" ? "archived" : "active",
        }),
      );
    case "migrate":
      return print(await migrate(client, path, inputFile(), options));
    case "query": {
      const bytes = await readFile(inputFile());
      if (!isUtf8(bytes)) throw new UsageError("SQL document must be valid UTF-8");
      const sql = bytes.toString("utf8");
      const input = flag("values");
      const values = input === undefined ? undefined : json(input, "--values");
      if (values !== undefined && !Array.isArray(values))
        throw new UsageError("--values requires a JSON array");
      if (!finiteJsonNumbers(values))
        throw new UsageError(
          "--values numbers must be finite. Use a quoted decimal string for larger values.",
        );
      if (input !== undefined && inexactJsonIntegers(input).length)
        throw new UsageError(
          "--values contains an integer changed by JSON parsing. Use a quoted decimal string.",
        );
      return print(await client.call("POST", `${path}/query`, { sql, values }));
    }
    case "schema": {
      const output = flag("output");
      if (output && options.has("describe"))
        throw new UsageError("Choose either --output or --describe");
      if (options.has("describe"))
        return print(await client.call("GET", `${path}/schema?view=model`));
      const schema = await client.call<{ sdl: string }>("GET", `${path}/schema`);
      if (output) return writeFile(output, schema.sdl);
      return deps.out(schema.sdl);
    }
    case "graphql": {
      const bytes = await readFile(inputFile());
      if (!isUtf8(bytes)) throw new UsageError("GraphQL document must be valid UTF-8");
      const query = bytes.toString("utf8");
      const input = flag("variables");
      const variables = input === undefined ? undefined : json(input, "--variables");
      if (variables !== undefined && !object(variables))
        throw new UsageError("--variables requires a JSON object");
      if (!finiteJsonNumbers(variables))
        throw new UsageError(
          "--variables numbers must be finite. Use a quoted decimal string for larger values.",
        );
      const result = await client.call<{ errors?: unknown[] }>("POST", `${path}/graphql`, {
        query,
        variables,
        operationName: flag("operation-name"),
      });
      if (result.errors?.length) throw new ApiError(200, result, "viewer", client.origin);
      return print(result);
    }
    case "identities": {
      const query = new URLSearchParams({ username: need(flag("username"), "--username") });
      return print(await client.call("GET", `${path}/identities?${query}`));
    }
    case "access": {
      const input = inputFile();
      return print(
        await client.call("PUT", `${path}/access`, json(await readFile(input, "utf8"), input)),
      );
    }
  }
}
