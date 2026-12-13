#!/usr/bin/env node
/**
 * The TDAS command-line tool for operators and Storage authors. Sign-in uses a loopback redirect
 * and PKCE, with separate system credential store entries for operator and viewer sessions.
 */
import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  CatalogTemplate,
  ConnectResult,
  CredentialInput,
  DefinitionView,
} from "../contracts/operator.ts";
import { requiresCredentialPair, usesAwsCredentials } from "../contracts/operator.ts";
import {
  ApiError,
  type CliDeps,
  Client,
  type CredentialStore,
  credentialAccount,
  login,
  loginCommand,
  type Mode,
  type Options,
  serviceOrigin,
  signedIn,
  UsageError,
} from "./auth.ts";
import { readSecret, SecretInputError } from "./secret-input.ts";
import { storageCommand, storageUsage } from "./storage.ts";

export type { CliDeps, CredentialStore } from "./auth.ts";
export { ApiError } from "./auth.ts";

const KEYRING_SERVICE = "tableau-data-app-service";
/** The system credential store. The native module loads only when a command needs it. */
export function keyringStore(): CredentialStore {
  const entry = async (account: string) =>
    new (await import("@napi-rs/keyring")).AsyncEntry(KEYRING_SERVICE, account);
  return {
    get: async (account) => (await (await entry(account)).getPassword()) ?? undefined,
    set: async (account, value) => (await entry(account)).setPassword(value),
    delete: async (account) => {
      await (await entry(account)).deletePassword();
    },
  };
}

export function browserLaunch(url: string, platform: NodeJS.Platform = process.platform) {
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? [
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "Start-Process -FilePath $env:TDAS_BROWSER_URL",
            ],
          ]
        : ["xdg-open", [url]];
  return {
    command: command as string,
    args: args as string[],
    env: platform === "win32" ? { ...process.env, TDAS_BROWSER_URL: url } : process.env,
  };
}

export function openInBrowser(url: string): Promise<void> {
  const { command, args, env } = browserLaunch(url);
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true, env });
    // The URL is always printed too, so a missing opener is not an error.
    child.once("error", () => resolve());
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

const USAGE = `Usage: tdas <command>

  discover --service <origin> [--operator|--viewer]  Show public or signed-in discovery
  login --service <origin> [--viewer]      Sign in through Tableau in the browser
  logout [--viewer]                        Forget the stored bearer
  whoami [--viewer]                        Show the signed-in identity

  catalog list                             List available connection templates
  catalog show <id>                        Read one template and its definition defaults
  packages list                            List installed provider packages and versions
  packages show <id>                       Read all operation contracts in a package
  packages search [terms] [--limit <n>] [--after <name>]   Search installed packages
  packages operations <id> [search terms]   Find operation names and descriptions
  packages operation <qualified-name>      Inspect one operation, its requirements and example

  definitions list
  definitions show <id>
  definitions create <file.json>
  definitions secret <id> <field>          Set a write-only clientSecret, signingSecret, signingPrivateKey or credential
  definitions connect <id>                 Authorize a shared connection
  definitions bind <id> <operation> [<options.json>]  Enable one installed operation
  definitions unbind <id> <operation>       Remove one binding
  definitions update <id> [<changes.json>] [--audience add|remove <site>] [--enable] [--disable]
  definitions redefine <id> <file.json>    Ends existing connections
  definitions retire <id>                  Ends existing connections

  connections list [--definition <id>] [--status <status>] [--limit <n>] [--before <connectionId>]
  connections disconnect <connectionId>

  sites list
  sites add <deployment> <content-url>
  sites enable|disable|remove <site>

  operators list
  operators add <deployment> <site-content-url> <username>
  operators remove <operatorId>

  apps
  jobs list [--state <state>] [--handler <name>] [--before <jobId>]
  jobs cancel <jobId>
  sessions revoke <deployment:siteId:userId>
  audit [--definition <id>] [--limit <n>] [--before <id>]

${storageUsage}

Options:
  --service <origin>   Service to use; defaults to TDAS_SERVICE, then the last login
  --from-file <path>   Read the secret from a file (preserves newlines)
  --value <value>      Read a secret from the command argument (exposure warning)
  --clear              Explicitly clear the selected secret`;

/** Splits `--name value` and `--flag` options from positional arguments. */
function parse(argv: string[]): { positional: string[]; options: Options } {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  const valued = new Set([
    "service",
    "audience",
    "definition",
    "status",
    "state",
    "handler",
    "limit",
    "before",
    "after",
    "from-file",
    "value",
    "name",
    "workspace",
    "file",
    "config",
    "migration-id",
    "predecessor",
    "values",
    "output",
    "variables",
    "operation-name",
    "username",
    "confirm",
    "restart",
    "revision",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const values = options.get(name) ?? [];
    if (name === "audience") {
      const op = argv[++i];
      const site = argv[++i];
      if ((op !== "add" && op !== "remove") || site === undefined)
        throw new UsageError("--audience takes add or remove and a site");
      values.push(`${op}:${site}`);
    } else if (valued.has(name)) {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      values.push(value);
    } else if (["enable", "disable", "clear", "operator", "viewer", "describe"].includes(name))
      values.push("");
    else throw new UsageError(`Unknown option --${name}`);
    options.set(name, values);
  }
  return { positional, options };
}

async function readJson(path: string | undefined): Promise<unknown> {
  if (!path) throw new UsageError("A JSON file is required");
  const bytes = path === "-" ? await readStdin() : await readFile(path);
  if (!isUtf8(bytes)) throw new UsageError(`${path} must be valid UTF-8`);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new UsageError(`${path} is not valid JSON`);
  }
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

type Site = { id: string; deploymentId: string; contentUrl: string };

/** A site named by its ID or by its content URL, when that is unambiguous. */
async function resolveSite(client: Client, name: string | undefined): Promise<Site> {
  if (name === undefined) throw new UsageError("Missing site");
  const { sites } = await client.call<{ sites: Site[] }>("GET", "/v1/admin/sites");
  const byId = sites.find((s) => s.id === name);
  if (byId) return byId;
  const contentUrl = name.toLowerCase();
  const matches = sites.filter((s) => s.contentUrl.toLowerCase() === contentUrl);
  if (matches.length === 1) return matches[0] as Site;
  if (matches.length > 1)
    throw new UsageError(`${name} names sites on several deployments; use the site ID`);
  throw new UsageError(`No trusted site ${name}`);
}

const need = (value: string | undefined, what: string): string => {
  if (!value) throw new UsageError(`Missing ${what}`);
  return value;
};

const enc = encodeURIComponent;

function operationPath(name: string): string {
  const dot = name.indexOf(".");
  if (dot < 1 || dot === name.length - 1)
    throw new UsageError("Use a qualified name such as slack.files.upload-report");
  return `/v1/admin/packages/${enc(name.slice(0, dot))}/operations/${enc(name)}`;
}

async function run(argv: string[], deps: CliDeps): Promise<void> {
  const { positional, options } = parse(argv);
  const [group, action, ...rest] = positional;
  const print = (value: unknown) => deps.out(JSON.stringify(value, null, 2));
  const flag = (name: string) => options.get(name)?.at(-1);
  const filters = (names: string[]) => {
    const q = new URLSearchParams();
    for (const name of names) {
      const value = flag(name);
      if (value !== undefined) q.set(name, value);
    }
    const s = q.toString();
    return s ? `?${s}` : "";
  };

  if (options.has("viewer") && options.has("operator"))
    throw new UsageError("Choose either --viewer or --operator");
  if (options.has("restart") && !(group === "storage" && action === "create"))
    throw new UsageError("--restart is only available for storage create");
  const mode: Mode = options.has("viewer") ? "viewer" : "operator";
  if (
    mode === "viewer" &&
    !["discover", "login", "logout", "whoami", "storage"].includes(group ?? "")
  )
    throw new UsageError("This command requires operator sign-in");

  switch (group) {
    case "discover": {
      if (action !== undefined)
        throw new UsageError("Usage: tdas discover --service <origin> [--operator|--viewer]");
      const client =
        options.has("operator") || options.has("viewer")
          ? await signedIn(deps, options, mode)
          : new Client(deps, await serviceOrigin(deps, options), undefined);
      return print(await client.call("GET", "/v1/discovery"));
    }
    case "login":
      return await login(deps, await serviceOrigin(deps, options, mode), mode);
    case "logout": {
      const origin = await serviceOrigin(deps, options, mode);
      await deps.store.delete(credentialAccount(origin, mode));
      deps.err(`Signed out of ${origin}`);
      return;
    }
    case "whoami":
      return print(await (await signedIn(deps, options, mode)).call("GET", "/v1/session"));
    case "storage":
      return await storageCommand(deps, action, rest, options);
    case "apps":
      return print(await (await signedIn(deps, options)).call("GET", "/v1/admin/apps"));
    case "audit":
      return print(
        await (await signedIn(deps, options)).call(
          "GET",
          `/v1/admin/audit${filters(["definition", "limit", "before"])}`,
        ),
      );
  }

  const client = await signedIn(deps, options);
  const key = `${group ?? ""} ${action ?? ""}`;
  const [first, second, third] = rest;
  switch (key) {
    case "catalog list": {
      const { templates } = await client.call<{ templates: CatalogTemplate[] }>(
        "GET",
        "/v1/admin/catalog",
      );
      return print({
        templates: templates.map(({ id, name, description }) => ({ id, name, description })),
      });
    }
    case "catalog show":
      return print(
        await client.call("GET", `/v1/admin/catalog/${enc(need(first, "template ID"))}`),
      );
    case "packages list":
      return print(await client.call("GET", "/v1/admin/packages"));
    case "packages show":
      return print(
        await client.call("GET", `/v1/admin/packages/${enc(need(first, "package ID"))}`),
      );
    case "packages search": {
      const q = new URLSearchParams(filters(["limit", "after"]));
      if (rest.length) q.set("q", rest.join(" "));
      return print(
        await client.call("GET", "/v1/admin/provider-operations" + (q.size ? "?" + q : "")),
      );
    }
    case "packages operations": {
      const id = need(first, "package ID");
      const terms = rest.slice(1).join(" ");
      const suffix = terms ? "?" + new URLSearchParams({ q: terms }) : "";
      return print(await client.call("GET", `/v1/admin/packages/${enc(id)}/operations${suffix}`));
    }
    case "packages operation":
      return print(
        await client.call("GET", operationPath(need(first, "qualified operation name"))),
      );
    case "definitions list":
      return print(await client.call("GET", "/v1/admin/definitions"));
    case "definitions show":
      return print(
        await client.call("GET", `/v1/admin/definitions/${enc(need(first, "definition ID"))}`),
      );
    case "definitions create":
      return print(await client.call("POST", "/v1/admin/definitions", await readJson(first)));
    case "definitions secret": {
      const id = need(first, "definition ID"),
        field = need(second, "secret field");
      if (!["clientSecret", "signingSecret", "signingPrivateKey", "credential"].includes(field))
        throw new UsageError("Unknown secret field");
      const { definition } = await client.call<{ definition: DefinitionView }>(
        "GET",
        `/v1/admin/definitions/${enc(id)}`,
      );
      const value = await readSecret(options, deps.err, deps.secretInput);
      let credential: CredentialInput | null = null;
      if (field === "credential" && value !== null) {
        if (definition.credentialImport) credential = { kind: "import", value };
        else if (
          definition.authentication.method === "static" &&
          !usesAwsCredentials(definition.credentialPlacement) &&
          !requiresCredentialPair(definition.credentialPlacement)
        )
          credential = { kind: "token", value };
        else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(value);
          } catch {
            throw new UsageError("The credential needs a JSON object");
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new UsageError("The credential needs a JSON object");
          credential = {
            ...parsed,
            kind:
              definition.authentication.method === "tableau_pat"
                ? "tableau-pat"
                : usesAwsCredentials(definition.credentialPlacement)
                  ? "aws"
                  : requiresCredentialPair(definition.credentialPlacement)
                    ? "basic"
                    : "jwt",
          } as CredentialInput;
        }
      }
      return print(
        await client.call("PUT", `/v1/admin/definitions/${enc(id)}/secrets`, {
          expectedVersion: definition.version,
          ...(field === "credential" ? { credential } : { secrets: { [field]: value } }),
        }),
      );
    }
    case "definitions connect": {
      const started = await client.call<ConnectResult>(
        "POST",
        `/v1/admin/definitions/${enc(need(first, "definition ID"))}/connect`,
      );
      if (started.kind === "connected") return print(started);
      deps.err("Approve the shared connection in the browser:");
      deps.out(started.url);
      return await deps.open(started.url);
    }
    case "definitions bind":
    case "definitions unbind": {
      const id = need(first, "definition ID");
      const name = need(second, "qualified operation name");
      const installedPath = operationPath(name);
      if (rest.length > (action === "bind" ? 3 : 2))
        throw new UsageError(`Too many arguments to definitions ${action}`);
      const path = `/v1/admin/definitions/${enc(id)}`;
      const state = await client.call<{ definition: DefinitionView }>("GET", path);
      const { version, operations = {} } = state.definition;
      const changes: Record<string, unknown> = { ...operations };
      if (action === "unbind") {
        if (!Object.hasOwn(changes, name)) return print(state);
        delete changes[name];
      } else {
        const { contractMajor } = await client.call<{ contractMajor: number }>(
          "GET",
          installedPath,
        );
        const options = third ? await readJson(third) : (operations[name]?.options ?? {});
        if (typeof options !== "object" || options === null || Array.isArray(options))
          throw new UsageError("Operation options must be a JSON object");
        const binding = { contractMajor, enabled: true, options };
        if (isDeepStrictEqual(operations[name], binding)) return print(state);
        changes[name] = binding;
      }
      return print(
        await client.call("PATCH", path, { expectedVersion: version, operations: changes }),
      );
    }
    case "definitions update": {
      const id = need(first, "definition ID");
      const changes = (second ? await readJson(second) : {}) as Record<string, unknown>;
      if (typeof changes !== "object" || changes === null || Array.isArray(changes))
        throw new UsageError("The changes file must hold a JSON object");
      const { definition: current } = await client.call<{ definition: DefinitionView }>(
        "GET",
        `/v1/admin/definitions/${enc(id)}`,
      );
      const audienceOps = options.get("audience") ?? [];
      if (audienceOps.length) {
        if (
          Object.hasOwn(changes, "audience") &&
          (!Array.isArray(changes.audience) ||
            changes.audience.some((site) => typeof site !== "string"))
        )
          throw new UsageError("The replacement audience must be an array of site record IDs");
        const audience = new Set(
          Object.hasOwn(changes, "audience") ? (changes.audience as string[]) : current.audience,
        );
        for (const op of audienceOps) {
          const [verb, ...site] = op.split(":");
          const resolved = await resolveSite(client, site.join(":"));
          if (verb === "add") audience.add(resolved.id);
          else audience.delete(resolved.id);
        }
        changes.audience = [...audience];
      }
      if (options.has("enable")) changes.enabled = true;
      if (options.has("disable")) changes.enabled = false;
      if (!Object.keys(changes).length) throw new UsageError("Nothing to change");
      return print(
        await client.call("PATCH", `/v1/admin/definitions/${enc(id)}`, {
          ...changes,
          expectedVersion: Object.hasOwn(changes, "expectedVersion")
            ? changes.expectedVersion
            : current.version,
        }),
      );
    }
    case "definitions redefine": {
      const id = need(first, "definition ID");
      const { definition } = await client.call<{ definition: DefinitionView }>(
        "GET",
        `/v1/admin/definitions/${enc(id)}`,
      );
      const body = await readJson(second);
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new UsageError("The definition file must hold a JSON object");
      return print(
        await client.call("PUT", `/v1/admin/definitions/${enc(id)}`, {
          ...body,
          expectedVersion: Object.hasOwn(body, "expectedVersion")
            ? Reflect.get(body, "expectedVersion")
            : definition.version,
        }),
      );
    }
    case "definitions retire": {
      const id = need(first, "definition ID");
      const { definition } = await client.call<{ definition: DefinitionView }>(
        "GET",
        `/v1/admin/definitions/${enc(id)}`,
      );
      return print(
        await client.call("POST", `/v1/admin/definitions/${enc(id)}/retire`, {
          expectedVersion: definition.version,
        }),
      );
    }

    case "connections list":
      return print(
        await client.call(
          "GET",
          `/v1/admin/connections${filters(["definition", "status", "limit", "before"])}`,
        ),
      );
    case "connections disconnect":
      return print(
        await client.call("DELETE", `/v1/admin/connections/${enc(need(first, "connection ID"))}`),
      );

    case "sites list":
      return print(await client.call("GET", "/v1/admin/sites"));
    case "sites add":
      return print(
        await client.call("POST", "/v1/admin/sites", {
          deploymentId: need(first, "deployment ID"),
          contentUrl: second ?? need(undefined, "site content URL"),
        }),
      );
    case "sites enable":
    case "sites disable": {
      const site = await resolveSite(client, first);
      return print(
        await client.call("PATCH", "/v1/admin/sites", {
          id: site.id,
          enabled: action === "enable",
        }),
      );
    }
    case "sites remove": {
      const site = await resolveSite(client, first);
      return print(await client.call("DELETE", "/v1/admin/sites", { id: site.id }));
    }

    case "operators list":
      return print(await client.call("GET", "/v1/admin/operators"));
    case "operators add":
      return print(
        await client.call("POST", "/v1/admin/operators", {
          deploymentId: need(first, "deployment ID"),
          siteContentUrl: second ?? need(undefined, "site content URL"),
          username: need(third, "username"),
        }),
      );
    case "operators remove":
      return print(
        await client.call("DELETE", "/v1/admin/operators", { id: need(first, "operator ID") }),
      );

    case "jobs list":
      return print(
        await client.call(
          "GET",
          `/v1/admin/jobs${filters(["state", "handler", "limit", "before"])}`,
        ),
      );
    case "jobs cancel":
      return print(
        await client.call("POST", `/v1/admin/jobs/${enc(need(first, "Job ID"))}/cancel`),
      );
    case "sessions revoke":
      return print(
        await client.call(
          "POST",
          `/v1/admin/identities/${enc(need(first, "identity key"))}/revoke-sessions`,
        ),
      );
  }
  throw new UsageError(group ? `Unknown command: ${positional.join(" ")}` : "");
}

/** Runs one command and returns its exit code. */
export async function tdas(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "help" || argv.includes("--help") || argv.length === 0) {
    deps.out(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  try {
    await run(argv, deps);
    return 0;
  } catch (error) {
    if (error instanceof UsageError || error instanceof SecretInputError) {
      deps.err(error.message ? `${error.message}\n\n${USAGE}` : USAGE);
      return 2;
    }
    if (error instanceof ApiError) {
      deps.err(JSON.stringify(error.body ?? { error: { message: error.message } }, null, 2));
      if (error.status === 401)
        deps.err(`Sign in again with ${loginCommand(error.mode, error.origin)}`);
      return 1;
    }
    deps.err((error as Error).message);
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await tdas(process.argv.slice(2), {
    fetch,
    store: keyringStore(),
    open: openInBrowser,
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    env: process.env,
  });
