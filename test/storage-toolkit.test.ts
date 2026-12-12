import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import Fastify from "fastify";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";
import { discoveryRoutes } from "../src/http/routes/discovery.ts";
import type { Services } from "../src/http/services.ts";
import { pkceChallenge } from "../src/platform/secrets.ts";
import { ServiceError } from "../src/sdk/index.ts";
import { StorageGraphQLError, workspace } from "../src/sdk/storage.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const origin = "https://service.example";
const id = "c5d73e3d-d0a6-48a9-926f-6718cf16d947";
const path = `/v1/storage/workspaces/${id}`;
const authorization = "Tableau-Service-Authorization";
const session = {
  identity: { deploymentId: "cloud", siteId: "site", userId: "author" },
  appId: "tdas-cli",
  attribution: {},
  expiresAt: "2099-01-01T00:00:00Z",
};

function cli(fetch: CliDeps["fetch"], open: CliDeps["open"] = async () => assert.fail()) {
  const credentials = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  return {
    credentials,
    out,
    err,
    /** Text piped to the next runs' stdin; undefined leaves stdin unset. */
    stdin: undefined as string | undefined,
    async run(...args: string[]) {
      out.length = 0;
      err.length = 0;
      return tdas(args, {
        fetch,
        open,
        store: {
          get: async (account) => credentials.get(account),
          set: async (account, value) => {
            credentials.set(account, value);
          },
          delete: async (account) => {
            credentials.delete(account);
          },
        },
        out: (text) => out.push(text),
        err: (text) => err.push(text),
        env: {},
        ...(this.stdin === undefined
          ? {}
          : {
              secretInput: {
                stdin: Object.assign(Readable.from([this.stdin]), { isTTY: false }),
              },
            }),
      });
    },
  };
}

const body = (init?: RequestInit) => JSON.parse(String(init?.body));

test("CLI viewer login redeems from a verified loopback and keeps the operator record distinct", async () => {
  let loopback: { redirectUri: string; state: string } | undefined;
  let challenge: string | undefined;
  let redirectOutsideService = false;
  const authorizations: (string | null)[] = [];
  const t = cli(
    async (request, init) => {
      const url = new URL(String(request));
      assert.equal(url.origin, origin);
      assert.equal(init?.redirect, "manual");
      switch (url.pathname) {
        case "/v1/app-sign-ins": {
          assert.equal(init?.method, "POST");
          const started = body(init);
          assert.equal(started.appId, "tdas-cli");
          assert.equal(new Headers(init.headers).has(authorization), false);
          loopback = started.loopback;
          challenge = started.proofHash;
          return Response.json({
            transactionId: "cli-sign-in",
            url: redirectOutsideService
              ? "https://wrong.example/sign-in/cli-sign-in"
              : `${origin}/sign-in/cli-sign-in`,
          });
        }
        case "/v1/app-sign-ins/cli-sign-in/redeem": {
          const { code, proof } = body(init);
          assert.equal(code, "viewer-code");
          assert.equal(pkceChallenge(proof), challenge);
          return Response.json({ bearer: "viewer-token", session });
        }
        case "/v1/operator-sign-ins/token":
          assert.equal(body(init).code, "operator-code");
          assert.equal(pkceChallenge(body(init).verifier), challenge);
          return Response.json({ bearer: "operator-token", session });
        case "/v1/discovery":
          authorizations.push(new Headers(init?.headers).get(authorization));
          return Response.json({});
        default:
          assert.fail(`Unexpected request to ${url.pathname}`);
      }
    },
    async (address) => {
      const url = new URL(address);
      assert.equal(url.origin, origin);
      let code = "viewer-code";
      if (url.pathname === "/operator-sign-in") {
        loopback = {
          redirectUri: url.searchParams.get("redirect_uri") ?? "",
          state: url.searchParams.get("state") ?? "",
        };
        challenge = url.searchParams.get("code_challenge") ?? "";
        code = "operator-code";
      } else {
        assert.equal(url.pathname, "/sign-in/cli-sign-in");
      }
      assert.ok(loopback);
      const callback = new URL(loopback.redirectUri);
      assert.equal(callback.hostname, "127.0.0.1");
      assert.equal(callback.pathname, "/callback");
      callback.searchParams.set("code", "wrong-code");
      callback.searchParams.set("state", "wrong-state");
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", loopback.state);
      assert.equal((await fetch(callback)).status, 200);
    },
  );
  assert.equal(await t.run("login", "--service", origin), 0, t.err.join("\n"));
  assert.equal(await t.run("login", "--viewer", "--service", origin), 0, t.err.join("\n"));
  assert.doesNotMatch(t.out.join("\n"), /viewer-token/);
  assert.equal(await t.run("discover", "--viewer"), 0);
  assert.equal(await t.run("discover", "--operator"), 0);
  assert.equal(await t.run("discover"), 0);
  assert.deepEqual(authorizations, ["Bearer viewer-token", "Bearer operator-token", null]);
  assert.equal(await t.run("logout", "--viewer"), 0);
  assert.equal(await t.run("discover", "--viewer"), 2);
  assert.equal(await t.run("discover", "--operator"), 0);
  assert.equal(authorizations.at(-1), "Bearer operator-token");
  redirectOutsideService = true;
  assert.equal(await t.run("login", "--viewer", "--service", origin), 1);
  assert.match(t.err.join("\n"), /outside the service origin/);
});

test("CLI recovers workspace creation after a lost response and refuses a different creator", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-cli-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const initial = { id, label: "purchasing", revision: 0, roles: { reader: "r", editor: "e" } };
  let login = session.identity.userId;
  let key: string | undefined;
  let creates = 0;
  const t = cli(async (request, init) => {
    const url = new URL(String(request));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get(authorization), "Bearer viewer-token");
    if (url.pathname === "/v1/session")
      return Response.json({ ...session, identity: { ...session.identity, userId: login } });
    assert.equal(url.pathname, "/v1/storage/workspaces");
    assert.equal(init?.method, "POST");
    const { label, creationKey } = body(init);
    assert.equal(label, initial.label);
    assert.match(creationKey, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
    assert.equal(JSON.parse(await readFile(file, "utf8")).creation.key, creationKey);
    if (++creates === 1) {
      key = creationKey;
      throw new Error("Lost the response after commit");
    }
    assert.equal(creationKey, key);
    return Response.json({ workspace: initial });
  });
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const create = (...args: string[]) =>
    t.run("storage", "create", "--config", file, "--name", "purchasing", ...args);
  assert.equal(await create(), 1);
  assert.match(t.err.join("\n"), /Lost the response/);
  assert.equal(JSON.parse(await readFile(file, "utf8")).workspaceId, undefined);
  login = "different-author";
  assert.equal(await create(), 2);
  assert.equal(creates, 1);
  login = session.identity.userId;
  assert.equal(await create(), 0, t.err.join("\n"));
  const config = JSON.parse(await readFile(file, "utf8"));
  assert.equal(config.service, origin);
  assert.equal(config.workspaceId, id);
  assert.deepEqual(config.roles, initial.roles);
  assert.ok((await stat(join(temp, "migrations"))).isDirectory());
  assert.doesNotMatch(JSON.stringify(config), /viewer-token/);
});

test("automated Storage creation polls with the saved key and only restarts by request", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-auto-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const label = "Purchasing";
  const roles = { reader: "r", editor: "e" };
  const requests: Record<string, unknown>[] = [];
  const t = cli(async (request, init) => {
    assert.equal(new Headers(init?.headers).get(authorization), "Bearer viewer-token");
    if (String(request) === `${origin}/v1/session`) return Response.json(session);
    assert.equal(String(request), `${origin}/v1/storage/workspaces`);
    const input = body(init);
    assert.equal(input.creationKey, JSON.parse(await readFile(file, "utf8")).creation.key);
    requests.push(input);
    if (requests.length === 1)
      return Response.json(
        { error: { code: "storage-request-expired", restartGeneration: 4 } },
        { status: 409 },
      );
    if (requests.length === 2) throw new Error("Response lost");
    if (requests.length === 3)
      return Response.json(
        { request: { id, state: "waiting", observedAt: null, retryAfterSeconds: 1 } },
        { status: 202 },
      );
    return Response.json({ workspace: { id, label, revision: 0, roles } });
  });
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const create = (...args: string[]) =>
    t.run("storage", "create", "--service", origin, "--name", label, "--config", file, ...args);
  assert.equal(await create(), 1);
  assert.match(t.err.join("\n"), /--restart 4/);
  assert.equal(await create("--restart"), 2);
  assert.equal(await create("--restart", "0"), 2);
  assert.equal(await create("--restart", "4"), 1);
  assert.match(t.err.join("\n"), /--restart 4/);
  assert.equal(await create("--restart", "4"), 0, t.err.join("\n"));
  const config = JSON.parse(await readFile(file, "utf8"));
  const original = { label, creationKey: config.creation.key };
  const restart = { ...original, restartGeneration: 4 };
  assert.deepEqual(requests, [original, restart, restart, original]);
  assert.equal(config.workspaceId, id);
  assert.deepEqual(config.roles, roles);
  assert.equal(JSON.parse(t.out.join("")).workspace.id, id);
  assert.match(t.err.join("\n"), new RegExp(id));
  assert.doesNotMatch([...t.out, ...t.err].join("\n"), /viewer-token|operator|create-[\w-]{20}/);
  assert.equal(await create("--restart", "4"), 2);
  assert.equal(requests.length, 4);
});

test("the CLI leaves pending work resumable across timeout, sign-in expiry and host failure", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-pending-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "author's workspace config.json");
  const label = "Author's Budget & Purchasing";
  const statuses = [202, 401, 403, 503];
  const keys: string[] = [];
  const t = cli(async (request, init) => {
    if (String(request) === `${origin}/v1/session`) return Response.json(session);
    keys.push(body(init).creationKey);
    const status = statuses.shift();
    assert.ok(status);
    if (status === 202)
      return Response.json(
        { request: { id, state: "retrying", observedAt: null, retryAfterSeconds: 180 } },
        { status },
      );
    return Response.json({ error: { code: `failure-${status}` } }, { status });
  });
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const create = () =>
    t.run("storage", "create", "--service", origin, "--name", label, "--config", file);
  assert.equal(await create(), 1);
  const resume = t.err.join("\n").match(/Resume from this directory with (.+)/)?.[1];
  assert.ok(resume, t.err.join("\n"));
  if (process.platform !== "win32") {
    const args = execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${resume}`], {
      encoding: "utf8",
    }).split("\0");
    assert.deepEqual(args, [
      process.execPath,
      process.argv[1],
      "storage",
      "create",
      "--name",
      label,
      "--config",
      file,
      "--service",
      origin,
      "",
    ]);
  }
  const pending = JSON.parse(await readFile(file, "utf8"));
  assert.equal(pending.workspaceId, undefined);
  for (const status of [401, 403, 503]) {
    assert.equal(await create(), 1);
    assert.match(t.err.join("\n"), new RegExp(`failure-${status}`));
    if (status === 401) {
      assert.match(t.err.join("\n"), /tdas login --viewer/);
      assert.ok(t.err.join("\n").includes(resume));
    }
  }
  assert.deepEqual(keys, Array(4).fill(pending.creation.key));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), pending);
});

test("a delayed workspace result cannot replace a different project's binding", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-replaced-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const other = { service: origin, workspaceId: "another-project" };
  const t = cli(async (request) => {
    if (String(request) === `${origin}/v1/session`) return Response.json(session);
    await writeFile(file, JSON.stringify(other));
    return Response.json({ workspace: { id, label: "Purchasing", revision: 0 } });
  });
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  assert.notEqual(
    await t.run("storage", "create", "--service", origin, "--name", "Purchasing", "--config", file),
    0,
  );
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), other);
});

test("a project replacement at final publication wins over the delayed completion", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-conflict-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const other = JSON.stringify({ service: origin, workspaceId: "another-project" });
  const replacement = join(temp, "checkout.json");
  await writeFile(replacement, other);
  let completing = false;
  const t = cli(async (request) => {
    if (String(request) === `${origin}/v1/session`) return Response.json(session);
    completing = true;
    return Response.json({ workspace: { id } });
  });
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const { rename, link } = fs;
  const checkout = async (to: unknown) => {
    if (completing && to === file) {
      completing = false;
      await rename(replacement, file);
    }
  };
  fs.rename = async (from, to) => {
    await checkout(to);
    await rename(from, to);
  };
  fs.link = async (from, to) => {
    await checkout(to);
    await link(from, to);
  };
  syncBuiltinESMExports();
  try {
    const result = await t.run(
      "storage",
      "create",
      "--service",
      origin,
      "--name",
      "Purchasing",
      "--config",
      file,
    );
    assert.equal(await readFile(file, "utf8"), other);
    assert.notEqual(result, 0);
    assert.match(t.err.join("\n"), /saved its previous contents/);
    assert.equal(
      (await fs.readdir(temp)).some((name) => name.endsWith(".attaching")),
      false,
    );
  } finally {
    Object.assign(fs, { rename, link });
    syncBuiltinESMExports();
  }
});

for (const restored of [false, true]) {
  test(`Storage resumes the same key after a writer exits during ${restored ? "recovery" : "attachment"}`, async (test) => {
    const temp = await mkdtemp(join(tmpdir(), "tdas-storage-interrupted-"));
    test.after(() => rm(temp, { recursive: true, force: true }));
    const file = join(temp, "tdas-storage.json");
    const keys: string[] = [];
    const t = cli(async (request, init) => {
      if (String(request) === `${origin}/v1/session`) return Response.json(session);
      keys.push(body(init).creationKey);
      if (keys.length === 1) throw new Error("Lost response");
      return Response.json({ workspace: { id } });
    });
    t.credentials.set(`viewer:${origin}`, "viewer-token");
    const create = () =>
      t.run("storage", "create", "--service", origin, "--name", "Purchasing", "--config", file);
    assert.equal(await create(), 1);
    // Reproduce the on-disk state after the pending config was moved aside.
    const pid = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim();
    const owner = join(`${file}.attaching`, `${pid}-${"a".repeat(43)}`);
    await mkdir(owner, { recursive: true });
    await writeFile(join(owner, "next"), "unpublished");
    await fs.rename(file, join(owner, "previous"));
    if (restored) await fs.link(join(owner, "previous"), file);
    assert.equal(await create(), 0, t.err.join("\n"));
    assert.deepEqual(keys, [keys[0], keys[0]]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).workspaceId, id);
    assert.deepEqual((await fs.readdir(temp)).sort(), ["migrations", "tdas-storage.json"]);
  });
}

test("a temporary gap during attachment cannot switch the project's service", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-origin-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const moved = join(temp, "previous");
  const keys: string[] = [];
  const t = cli(async (request, init) => {
    assert.equal(new URL(String(request)).origin, origin);
    if (String(request) === `${origin}/v1/session`) return Response.json(session);
    keys.push(body(init).creationKey);
    if (keys.length === 1) throw new Error("Lost response");
    return Response.json({ workspace: { id } });
  });
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  t.credentials.set("viewer-current-service", "https://other.example");
  const create = (...args: string[]) =>
    t.run("storage", "create", "--name", "Purchasing", "--config", file, ...args);
  assert.equal(await create("--service", origin), 1);
  // The first lookup misses a file that is back by the time the read resolves.
  const read = fs.readFile;
  let displaced = false;
  fs.readFile = (async (...[path, options]: Parameters<typeof read>) => {
    if (displaced || path !== file) return read(path, options);
    displaced = true;
    await fs.rename(file, moved);
    try {
      return await read(file, options);
    } finally {
      await fs.rename(moved, file);
    }
  }) as typeof read;
  syncBuiltinESMExports();
  try {
    assert.equal(await create(), 0, t.err.join("\n"));
    assert.equal(displaced, true);
    assert.deepEqual(keys, [keys[0], keys[0]]);
  } finally {
    fs.readFile = read;
    syncBuiltinESMExports();
  }
});

test("concurrent Storage creators persist and attach one request", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-concurrent-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const keys = new Set<string>();
  async function create() {
    const t = cli(async (request, init) => {
      if (String(request) === `${origin}/v1/session`) return Response.json(session);
      keys.add(body(init).creationKey);
      return Response.json({ workspace: { id } });
    });
    t.credentials.set(`viewer:${origin}`, "viewer-token");
    assert.equal(
      await t.run(
        "storage",
        "create",
        "--service",
        origin,
        "--name",
        "Purchasing",
        "--config",
        file,
      ),
      0,
      t.err.join("\n"),
    );
  }
  const { link } = fs;
  let publications = 0;
  fs.link = async (from, to) => {
    if (to === file && JSON.parse(await readFile(from, "utf8")).workspaceId) publications++;
    await link(from, to);
  };
  syncBuiltinESMExports();
  try {
    await Promise.all(Array.from({ length: 5 }, create));
    assert.equal(publications, 1);
  } finally {
    fs.link = link;
    syncBuiltinESMExports();
  }
  const config = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual([...keys], [config.creation.key]);
  assert.equal(config.workspaceId, id);
  const before = await stat(file);
  await create();
  assert.equal((await stat(file)).ino, before.ino);
});

test("automated login commands require operator confirmation and the reviewed revision", async () => {
  const actions: string[] = [];
  const t = cli(async (request, init) => {
    assert.equal(new Headers(init?.headers).get(authorization), "Bearer operator-token");
    assert.equal(init?.method, "POST");
    const input = body(init);
    actions.push(String(request));
    if (input.revision === 11)
      return Response.json({ error: { code: "storage-conflict" } }, { status: 409 });
    assert.deepEqual(input, { confirm: id, revision: 12 });
    return Response.json({ operation: { id } }, { status: 202 });
  });
  t.credentials.set("current-service", origin);
  t.credentials.set(origin, "operator-token");
  for (const action of ["rotate", "retry", "cancel"]) {
    const command = (...args: string[]) => t.run("storage", `${action}-logins`, id, ...args);
    assert.equal(await command(), 2);
    assert.equal(await command("--confirm", "wrong", "--revision", "12"), 2);
    assert.equal(await command("--confirm", id, "--revision", "12", "--viewer"), 2);
    assert.equal(await command("--confirm", id), 2);
    const target = `${origin}/v1/admin/storage/workspaces/${id}/logins/${action}`;
    assert.equal(await command("--confirm", id, "--revision", "11"), 1);
    assert.deepEqual(actions.splice(0), [target]);
    assert.equal(await command("--confirm", id, "--revision", "12"), 0, t.err.join("\n"));
    assert.deepEqual(actions.splice(0), [target]);
  }
});

test("only the operator supplies Storage login URLs and the creator resumes the same request", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-logins-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "tdas-storage.json");
  const namespace = `w_${id.replaceAll("-", "")}`;
  const logins = {
    model: `${namespace}_model`,
    reader: `${namespace}_reader`,
    editor: `${namespace}_editor`,
  };
  const passwords = { model: "m-secret/1", reader: "r-secret?2", editor: "e-secret@3" };
  const workspace = {
    id,
    label: "purchasing",
    revision: 0,
    roles: { reader: logins.reader, editor: logins.editor },
  };
  const authorRequests: unknown[] = [];
  let enrolled = false;
  const t = cli(async (request, init) => {
    const url = new URL(String(request));
    const token = new Headers(init?.headers).get(authorization);
    if (url.pathname === `/v1/admin/storage/workspaces/${id}/logins`) {
      assert.equal(token, "Bearer operator-token");
      if (init?.method === "PUT") {
        assert.deepEqual(body(init), { passwords });
        enrolled = true;
      }
      return Response.json({ id, logins, state: enrolled ? "enrolled" : "awaiting-logins" });
    }
    assert.equal(token, "Bearer viewer-token");
    if (url.pathname === "/v1/session") return Response.json(session);
    assert.equal(url.pathname, "/v1/storage/workspaces");
    const sent = body(init);
    assert.deepEqual(Object.keys(sent).sort(), ["creationKey", "label"]);
    authorRequests.push(sent);
    return enrolled
      ? Response.json({ workspace })
      : Response.json({ request: { id, state: "awaiting-logins" } }, { status: 202 });
  });
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  t.credentials.set("current-service", origin);
  t.credentials.set(origin, "operator-token");
  const create = (...args: string[]) =>
    t.run("storage", "create", "--config", file, "--name", "purchasing", ...args);
  const set = (...args: string[]) => t.run("storage", "set-logins", id, ...args);
  const at = (login: string, password: string) =>
    `postgres://${login}:${encodeURIComponent(password)}@db.example:5432/storage`;
  assert.equal(await create(), 0, t.err.join("\n"));
  assert.equal(JSON.parse(t.out.join("")).request.id, id);
  assert.equal(JSON.parse(await readFile(file, "utf8")).workspaceId, undefined);
  assert.equal(await create("--logins"), 2);
  assert.equal(await t.run("storage", "logins", id), 0);
  assert.deepEqual(JSON.parse(t.out.join("")).logins, logins);
  assert.equal(await set("--viewer"), 2);
  t.stdin = at(logins.model, passwords.model);
  assert.equal(await set(), 2);
  assert.match(t.err.join("\n"), /reader, editor/);
  t.stdin = at("wrong-user", passwords.editor);
  assert.equal(await set(), 2);
  assert.equal(t.err.join("").includes("wrong-user"), false);
  t.stdin = `${at(logins.editor, passwords.editor)}\r\n${at(logins.model, passwords.model)}\n${at(logins.reader, passwords.reader)}`;
  assert.equal(await set(), 0, t.err.join("\n"));
  let printed = [...t.out, ...t.err].join("");
  t.stdin = undefined;
  assert.equal(await create(), 0, t.err.join("\n"));
  assert.deepEqual(authorRequests[0], authorRequests[1]);
  const config = await readFile(file, "utf8");
  assert.equal(JSON.parse(config).workspaceId, id);
  printed += config + [...t.out, ...t.err].join("");
  for (const value of Object.values(passwords)) {
    assert.equal(printed.includes(value), false);
    assert.equal(printed.includes(encodeURIComponent(value)), false);
  }
});

test("CLI rejects invalid UTF-8 migration bytes before submitting SQL and preserves valid Unicode", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-utf8-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const sqlFile = join(temp, "001.sql");
  const submitted: unknown[] = [];
  const t = cli(async (_request, init) => {
    submitted.push(body(init));
    return Response.json({ revision: 1 });
  });
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const migrate = () =>
    t.run("storage", "migrate", "--workspace", id, "--file", sqlFile, "--predecessor", "0");
  for (const invalid of [
    Buffer.from("select 'Café';", "latin1"),
    Buffer.from("select 'Cafè';", "latin1"),
    Buffer.from([0x73, 0x65, 0x6c, 0x65, 0x63, 0x74, 0x20, 0xe2, 0x82]),
  ]) {
    await writeFile(sqlFile, invalid);
    assert.equal(await migrate(), 2);
    assert.match(t.err.join("\n"), /UTF-8/);
    assert.deepEqual(submitted, []);
  }
  const sql = "\ufeffselect 'Café', '東京', '�';\n";
  await writeFile(sqlFile, sql);
  assert.equal(await migrate(), 0, t.err.join("\n"));
  assert.deepEqual(submitted, [{ id: "001", predecessor: 0, sql }]);
});

test("CLI rejects invalid UTF-8 GraphQL mutations before submission and preserves valid Unicode", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-graphql-utf8-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const graphFile = join(temp, "mutation.graphql");
  const submitted: unknown[] = [];
  const t = cli(async (_request, init) => {
    submitted.push(body(init));
    return Response.json({ data: { createProduct: { product: { sku: "café" } } } });
  });
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const mutation =
    'mutation { createProduct(input: {product: {sku: "café", title: "Café"}}) { product { sku } } }';
  const graphql = () => t.run("storage", "graphql", "--workspace", id, "--file", graphFile);
  for (const invalid of [
    Buffer.from(mutation, "latin1"),
    Buffer.concat([
      Buffer.from('mutation { createProduct(input: {product: {title: "'),
      Buffer.from([0xe2, 0x82]),
    ]),
  ]) {
    await writeFile(graphFile, invalid);
    assert.equal(await graphql(), 2);
    assert.match(t.err.join("\n"), /UTF-8/);
    assert.deepEqual(submitted, []);
  }
  const query =
    '\ufeffmutation { createProduct(input: {product: {sku: "café", title: "東京 �"}}) { product { sku } } }\n';
  await writeFile(graphFile, query);
  assert.equal(await graphql(), 0, t.err.join("\n"));
  assert.deepEqual(submitted, [{ query }]);
});

test("CLI migration rejects unrelated revision flags and preserves explicit predecessor checks", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-predecessor-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const sqlFile = join(temp, "001.sql");
  const sql = "select 1;";
  await writeFile(sqlFile, sql);
  const calls: { method: string; payload: unknown }[] = [];
  const t = cli(async (_request, init) => {
    const payload = init?.body ? body(init) : undefined;
    calls.push({ method: init?.method ?? "GET", payload });
    if (init?.method === "GET") return Response.json({ workspace: { revision: 15 } });
    return payload.predecessor === 13
      ? Response.json({ error: { code: "storage-conflict" } }, { status: 409 })
      : Response.json({ revision: 16 });
  });
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const migrate = (...options: string[]) =>
    t.run("storage", "migrate", "--workspace", id, "--file", sqlFile, ...options);
  for (const options of [
    ["--revision", "13"],
    ["--predecessor", "13", "--revision", "15"],
  ]) {
    assert.equal(await migrate(...options), 2);
    assert.match(t.err.join("\n"), /--revision is not an option for storage migrate/);
    assert.deepEqual(calls, []);
  }
  assert.equal(await migrate("--viewer", "--service", origin), 0);
  assert.deepEqual(calls, [
    { method: "GET", payload: undefined },
    { method: "POST", payload: { id: "001", predecessor: 15, sql } },
  ]);
  calls.length = 0;
  assert.equal(await migrate("--predecessor", "13"), 1);
  assert.match(t.err.join("\n"), /storage-conflict/);
  assert.deepEqual(calls, [{ method: "POST", payload: { id: "001", predecessor: 13, sql } }]);
});

test("CLI forwards revision and access preconditions and separates Storage operator commands", async (test) => {
  const temp = await mkdtemp(join(tmpdir(), "tdas-storage-commands-"));
  test.after(() => rm(temp, { recursive: true, force: true }));
  const migrations = join(temp, "migrations");
  const sqlFile = join(migrations, "001.sql");
  const config = join(temp, "tdas-storage.json");
  const schemaFile = join(temp, "schema.graphql");
  const graphFile = join(temp, "request.graphql");
  const accessFile = join(temp, "access.json");
  await mkdir(migrations);
  await writeFile(sqlFile, "select $1;\n");
  await writeFile(config, JSON.stringify({ service: origin, workspaceId: id }));
  await writeFile(graphFile, "query Rows($take: Int!) { allRows(first: $take) { totalCount } }");
  await writeFile(accessFile, JSON.stringify({ version: 4, site: null, grants: [] }));
  const calls: { pathname: string; method?: string; payload?: unknown }[] = [];
  const graphFailure = { data: { allRows: null }, errors: [{ message: "Unavailable" }] };
  const t = cli(async (request, init) => {
    const { pathname } = new URL(String(request));
    assert.equal(
      new Headers(init?.headers).get(authorization),
      pathname.startsWith("/v1/admin/") ? "Bearer operator-token" : "Bearer viewer-token",
    );
    calls.push({
      pathname,
      method: init?.method ?? "GET",
      payload: init?.body ? body(init) : undefined,
    });
    switch (pathname) {
      case path:
        return Response.json({
          workspace: { revision: 8, migrations: [{ id: "001", predecessor: 0 }] },
        });
      case `${path}/schema`:
        return Response.json({ revision: 8, sdl: "type Query { id: ID! }\n" });
      case `${path}/access`:
        return Response.json(
          { error: { code: "storage-access-conflict" }, requestId: "test" },
          { status: 409 },
        );
      case `${path}/graphql`:
        return Response.json(graphFailure);
      default:
        return Response.json({});
    }
  });
  t.credentials.set("current-service", origin);
  t.credentials.set(origin, "operator-token");
  t.credentials.set("viewer-current-service", origin);
  t.credentials.set(`viewer:${origin}`, "viewer-token");
  const command = (...args: string[]) => t.run("storage", ...args, "--config", config);
  assert.equal(await command("migrate", "--file", sqlFile), 0);
  assert.deepEqual(calls.at(-1), {
    pathname: `${path}/migrations`,
    method: "POST",
    payload: { id: "001", predecessor: 0, sql: "select $1;\n" },
  });
  assert.equal(
    await command("migrate", "--file", sqlFile, "--migration-id", "002", "--predecessor", "8"),
    0,
  );
  assert.deepEqual(calls.at(-1)?.payload, { id: "002", predecessor: 8, sql: "select $1;\n" });
  assert.equal(await command("query", "--file", sqlFile, "--values", "[null,5]"), 0);
  assert.deepEqual(calls.at(-1)?.payload, { sql: "select $1;\n", values: [null, 5] });
  assert.equal(await command("schema", "--output", schemaFile), 0);
  assert.equal(await readFile(schemaFile, "utf8"), "type Query { id: ID! }\n");
  assert.equal(await command("access", "--file", accessFile), 1);
  assert.deepEqual(calls.at(-1)?.payload, { version: 4, site: null, grants: [] });
  assert.match(t.err.join("\n"), /storage-access-conflict/);
  assert.equal(
    await command(
      "graphql",
      "--file",
      graphFile,
      "--operation-name",
      "Rows",
      "--variables",
      '{"take":5}',
    ),
    1,
  );
  assert.deepEqual(JSON.parse(t.err.join("\n")), graphFailure);
  assert.deepEqual(calls.at(-1)?.payload, {
    query: await readFile(graphFile, "utf8"),
    variables: { take: 5 },
    operationName: "Rows",
  });
  assert.equal(await t.run("storage", "suspend", id), 0);
  assert.equal(await t.run("storage", "suspend", id, "--viewer"), 2);
  assert.deepEqual(calls.at(-1), {
    pathname: `/v1/admin/storage/workspaces/${id}`,
    method: "PATCH",
    payload: { state: "suspended" },
  });
  const beforePurge = calls.length;
  assert.equal(await t.run("storage", "purge", id), 2);
  assert.equal(await t.run("storage", "purge", id, "--confirm", "different"), 2);
  assert.equal(calls.length, beforePurge);
  assert.equal(await t.run("storage", "purge", id, "--confirm", id), 0);
  assert.deepEqual(calls.at(-1), {
    pathname: `/v1/admin/storage/workspaces/${id}`,
    method: "DELETE",
    payload: { confirm: id },
  });
});

test("optional browser Storage SDK binds variables and surfaces GraphQL errors on HTTP 200", async () => {
  let send = 0;
  const responses = [
    () => Response.json({ data: { row: { title: "paper" } } }),
    () => Response.json({ data: { row: null }, errors: [{ message: "denied", path: ["row"] }] }),
    () =>
      Response.json(
        { error: { code: "storage-unavailable", message: "Unavailable" } },
        { status: 503 },
      ),
  ];
  const graph = "query One($id: UUID!) { row(id: $id) { title } }";
  const service = await restorableService({
    origin,
    appId: "purchasing",
    attribution: {},
    fetch: async (request, init) => {
      const url = new URL(String(request));
      if (url.pathname === "/v1/session/restore")
        return sessionResponse({
          bearer: "viewer-token",
          session: { ...session, appId: "purchasing" },
        });
      assert.equal(url.pathname, `${path}/graphql`);
      assert.equal(new Headers(init?.headers).get(authorization), "Bearer viewer-token");
      assert.equal(init?.redirect, "error");
      assert.deepEqual(body(init), { query: graph, variables: { id }, operationName: "One" });
      const next = responses[send++];
      assert.ok(next);
      return next();
    },
  });
  const request = () =>
    workspace(service, id).graphql<{ row: { title: string } }>(graph, { id }, "One");
  assert.equal((await request()).row.title, "paper");
  await assert.rejects(request(), (error) => {
    assert.ok(error instanceof StorageGraphQLError);
    assert.deepEqual(error.errors, [{ message: "denied", path: ["row"] }]);
    assert.deepEqual(error.data, { row: null });
    return true;
  });
  await assert.rejects(request(), (error) => {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.code, "storage-unavailable");
    return true;
  });
  assert.equal(send, 3);
});

test("anonymous bootstrap serves a verifiable CLI and keeps optional Storage SDK imports public", async (test) => {
  const app = Fastify();
  test.after(() => app.close());
  const services: Pick<Services, "services"> = {
    services: [
      {
        id: "storage",
        contractHref: "/docs/storage",
        publicHref: "/docs/storage",
        mounted: { routes: () => {}, discover: () => undefined },
      },
      { id: "disabled", contractHref: "/docs/disabled", publicHref: "/docs/disabled" },
    ],
  };
  await discoveryRoutes(app, services as Services);
  const discovery = (await app.inject("/v1/discovery")).json();
  assert.equal(discovery.publicServices, undefined);
  assert.equal(discovery.services, undefined);
  assert.equal(discovery.cli.version, undefined);
  assert.equal(discovery.serverVersion, undefined);
  const archive = await app.inject(discovery.cli.href);
  assert.equal(archive.statusCode, 200);
  assert.equal(createHash("sha256").update(archive.rawPayload).digest("hex"), discovery.cli.sha256);
  for (const [key, file] of Object.entries({
    sdk: "sdk/index.js",
    sdkTypes: "sdk/index.d.ts",
    storageSdk: "sdk/storage.js",
    storageSdkTypes: "sdk/storage.d.ts",
    filesSdkTypes: "sdk/files.d.ts",
  })) {
    const href = `/v1/tools/${file}`;
    const asset = await app.inject(href);
    assert.equal(asset.statusCode, 200);
    if (key === "storageSdk" || key === "storageSdkTypes")
      assert.match(asset.body, /StorageGraphQLError/);
    else if (key === "filesSdkTypes") assert.match(asset.body, /FilesApi|FilesObject|upload/);
    else assert.doesNotMatch(asset.body, /StorageGraphQLError/);
  }
});
