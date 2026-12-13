import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createService } from "../src/sdk/index.ts";
import { sessionResponse } from "./support/sdk.ts";

/** A serialized IndexedDB fixture with structured clone and abort-before-commit semantics. */
function browser() {
  const values = new Map<string, string>();
  let key: CryptoKey | undefined;
  let tail = Promise.resolve();
  let opens = 0;
  let closes = 0;
  let fail = "";
  let hold: Promise<void> | undefined;
  const opened = Promise.withResolvers<void>();
  const listeners = new Set<(event: MessageEvent) => void>();
  const database = {
    close() {
      closes++;
    },
    transaction(_store: string, mode: string) {
      if (fail === "transaction") throw new Error("unavailable");
      let aborted = false;
      let completed = false;
      let candidate: CryptoKey | undefined;
      const request = { result: undefined as CryptoKey | undefined, onsuccess: () => {} };
      const transaction = {
        oncomplete: () => {},
        onabort: () => {},
        onerror: () => {},
        abort() {
          if (completed) throw new Error("completed");
          if (!aborted) {
            aborted = true;
            transaction.onabort();
          }
        },
        objectStore() {
          return {
            get() {
              return request;
            },
            add(value: CryptoKey) {
              assert.equal(mode, "readwrite");
              assert.equal(key, undefined, "a concurrent save must use the committed key");
              if (fail === "clone") throw new Error("cannot clone");
              candidate = structuredClone(value);
            },
          };
        },
      };
      const run = async () => {
        await hold;
        if (aborted) return;
        request.result = key && structuredClone(key);
        try {
          request.onsuccess();
        } catch {
          transaction.abort();
        }
        await Promise.resolve();
        if (aborted) return;
        key = candidate ?? key;
        completed = true;
        transaction.oncomplete();
      };
      tail = tail.then(run);
      return transaction;
    },
  };
  const indexedDB = {
    open() {
      opens++;
      opened.resolve();
      if (fail === "open") throw new Error("unavailable");
      const request = {
        result: database,
        transaction: { abort() {} },
        onupgradeneeded: () => {},
        onerror: () => {},
        onblocked: () => {},
        onsuccess: () => {},
      };
      void (async () => {
        if (fail === "blocked") request.onblocked();
        await hold;
        request.onsuccess();
      })();
      return request;
    },
  };
  const storage = {
    getItem(name: string) {
      return values.get(name) ?? null;
    },
    removeItem(name: string) {
      values.delete(name);
    },
    setItem(name: string, value: string) {
      if (fail === "save") throw new Error("quota");
      values.set(name, value);
    },
  };
  const window = {
    origin: "https://app.test",
    location: { href: "https://app.test/view" },
    document: { referrer: "" },
    crypto,
    indexedDB,
    get sessionStorage() {
      if (fail === "storage") throw new Error("denied");
      return storage;
    },
    open() {
      const popup = {
        closed: false,
        close() {
          this.closed = true;
        },
        location: {
          set href(_url: string) {
            queueMicrotask(() => {
              for (const listener of listeners)
                listener({
                  origin: new URL(_url).origin,
                  source: popup,
                  data: {
                    type: "tableau-service:sign-in",
                    transactionId: "tx",
                    code: "completion",
                  },
                } as unknown as MessageEvent);
            });
          },
        },
      };
      return popup;
    },
    addEventListener(_name: string, listener: (event: MessageEvent) => void) {
      listeners.add(listener);
    },
    removeEventListener(_name: string, listener: (event: MessageEvent) => void) {
      listeners.delete(listener);
    },
  };
  return {
    window: window as unknown as Window,
    values,
    storage,
    opened: opened.promise,
    get key() {
      return key;
    },
    get opens() {
      return opens;
    },
    get closes() {
      return closes;
    },
    set failure(value: string) {
      fail = value;
    },
    set hold(value: Promise<void> | undefined) {
      hold = value;
    },
  };
}

function client(
  host: ReturnType<typeof browser>,
  options: {
    token?: string;
    appId?: string;
    origin?: string;
    reply?: () => Response | Promise<Response>;
    factory?: typeof createService;
  } = {},
) {
  const tokens: string[] = [];
  const appId = options.appId ?? "a";
  const service = (options.factory ?? createService)({
    origin: options.origin ?? "https://service.test",
    appId,
    window: host.window,
    fetch: async (input, init) => {
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).has("cookie"), false);
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/restore")) {
        tokens.push(JSON.parse(String(init?.body)).restoreToken);
        return options.reply?.() ?? sessionResponse({ session: { appId } });
      }
      if (path.endsWith("/redeem"))
        return sessionResponse({
          restoreToken: options.token ?? "private-token",
          session: { appId },
        });
      assert.equal(path, "/v1/app-sign-ins");
      return Response.json({
        transactionId: "tx",
        url: `${new URL(String(input)).origin}/sign-in/tx`,
      });
    },
  });
  return { service, tokens };
}

function record(host: ReturnType<typeof browser>) {
  assert.equal(host.values.size, 1);
  const [scope, value] = [...host.values][0]!;
  return { scope, value };
}

test("interactive redemption seals a reload token with a stable non-exportable browser key", async () => {
  const host = browser();
  const first = client(host);
  await first.service.signIn();
  const saved = record(host);
  const key = host.key!;
  assert.equal(key.extractable, false);
  assert.deepEqual(key.algorithm, { name: "AES-GCM", length: 256 });
  assert.deepEqual(key.usages, ["encrypt", "decrypt"]);
  await assert.rejects(crypto.subtle.exportKey("raw", key));
  assert.doesNotMatch(saved.value, /private-token|fixture-bearer/);
  const [iv, ciphertext] = JSON.parse(saved.value) as number[][];
  assert.equal(iv!.length, 12);
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(iv!),
      additionalData: new TextEncoder().encode(saved.scope),
    },
    key,
    new Uint8Array(ciphertext!),
  );
  assert.equal(new TextDecoder().decode(decrypted), "private-token");
  const fresh = client(host, { origin: "https://service.test/ignored/path" });
  assert.equal(fresh.service.signedIn, false);
  const pending = fresh.service.restore();
  assert.equal(fresh.service.restore(), pending);
  assert.equal(await pending, true);
  assert.deepEqual(fresh.tokens, ["private-token"]);
  assert.deepEqual(record(host), saved, "restoration must not rewrite the ciphertext");
  fresh.service.signOut();
  assert.deepEqual(record(host), saved);
  assert.equal(await fresh.service.restore(), true);
  await first.service.signIn();
  assert.notEqual(record(host).value, saved.value, "every save has a fresh IV");
  assert.deepEqual(host.key, key);
  assert.equal("restoreToken" in fresh.service, false);
  assert.equal(JSON.stringify(fresh.service).includes("private-token"), false);
});

test("reload proofs isolate app, canonical service origin, page session and authenticated scope", async () => {
  const host = browser();
  await client(host).service.signIn();
  for (const options of [{ appId: "other" }, { origin: "https://other.test" }]) {
    const isolated = client(host, options);
    assert.equal(await isolated.service.restore(), false);
    assert.deepEqual(isolated.tokens, []);
  }
  assert.equal(await client(browser()).service.restore(), false);
  const { value } = record(host);
  host.values.clear();
  host.values.set(JSON.stringify(["tdas.restore.v1", "https://service.test", "other"]), value);
  const moved = client(host, { appId: "other" });
  assert.equal(await moved.service.restore(), false);
  assert.deepEqual(moved.tokens, []);
});

test("missing, unavailable and opaque browser storage preserve interactive and local renewal", async () => {
  for (const failure of [
    "",
    "storage",
    "open",
    "transaction",
    "clone",
    "save",
    "crypto",
    "opaque",
    "unknown",
  ]) {
    const host = browser();
    host.failure = failure;
    if (failure === "crypto") Object.defineProperty(host.window, "crypto", { value: {} });
    if (failure === "opaque" || failure === "unknown")
      Object.defineProperty(host.window, "origin", {
        value: failure === "opaque" ? "null" : undefined,
      });
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), false);
    assert.deepEqual(fresh.tokens, []);
    assert.equal(host.opens, 0, "a missing or inaccessible record needs no IndexedDB open");
    await fresh.service.signIn();
    assert.equal(fresh.service.signedIn, true);
    fresh.service.signOut();
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, ["private-token"]);
    if (failure) assert.equal(host.values.size, 0);
    if (failure === "opaque" || failure === "unknown") assert.equal(host.opens, 0);
  }
});

test("401 removes only the selected proof and never changes viewers; 403 retains renewal", async () => {
  for (const status of [401, 403]) {
    const host = browser();
    await client(host, { token: "viewer-a" }).service.signIn();
    let denied = true;
    const selected = client(host, {
      reply: () => (denied ? new Response(null, { status }) : sessionResponse()),
    });
    assert.equal(await selected.service.restore(), false);
    assert.equal(host.values.size, status === 401 ? 0 : 1);
    denied = false;
    assert.equal(await selected.service.restore(), status === 403);
    assert.deepEqual(selected.tokens, status === 401 ? ["viewer-a"] : ["viewer-a", "viewer-a"]);
    await client(host, { token: "viewer-b" }).service.signIn();
    const newer = record(host);
    denied = true;
    assert.equal(await selected.service.restore(), false);
    assert.deepEqual(record(host), newer, "an older viewer must not remove a replacement proof");
    denied = false;
    assert.equal(await selected.service.restore(), status === 403);
    assert.ok(selected.tokens.every((token) => token === "viewer-a"));
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, ["viewer-b"]);
  }
});

test("503, transport and malformed restore failures keep their selected proof for retry", async () => {
  for (const failure of ["503", "transport", "malformed"]) {
    const host = browser();
    await client(host).service.signIn();
    const saved = record(host);
    let failed = true;
    const fresh = client(host, {
      reply: () => {
        if (!failed) return sessionResponse();
        if (failure === "transport") throw new Error("offline");
        return failure === "503"
          ? new Response(null, { status: 503 })
          : Response.json({ bearer: "partial" });
      },
    });
    await assert.rejects(fresh.service.restore());
    assert.equal(fresh.service.signedIn, false);
    assert.deepEqual(record(host), saved);
    failed = false;
    assert.equal(await fresh.service.restore(), true);
  }
});

test("failed replacement removes the earlier accessible selection while retaining local renewal", async () => {
  const host = browser();
  await client(host, { token: "viewer-a" }).service.signIn();
  host.failure = "save";
  const replacement = client(host, { token: "viewer-b" });
  await replacement.service.signIn();
  assert.equal(host.values.size, 0);
  replacement.service.signOut();
  assert.equal(await replacement.service.restore(), true);
  assert.deepEqual(replacement.tokens, ["viewer-b"]);
  assert.equal(await client(host).service.restore(), false);
});

test("an inaccessible replacement save forgets the earlier saved selection on the same Service", async () => {
  const host = browser();
  let denied = false;
  const options = {
    token: "viewer-a",
    reply: () => (denied ? new Response(null, { status: 401 }) : sessionResponse()),
  };
  const selected = client(host, options);
  await selected.service.signIn();
  const saved = record(host);
  options.token = "viewer-b";
  host.failure = "storage";
  await selected.service.signIn();
  assert.equal(selected.service.signedIn, true);
  host.failure = "";
  assert.deepEqual(record(host), saved, "inaccessible storage retains the earlier saved proof");
  selected.service.signOut();
  assert.equal(await selected.service.restore(), true);
  assert.deepEqual(
    selected.tokens,
    ["viewer-b"],
    "the accepted token still supports local renewal",
  );
  denied = true;
  assert.equal(await selected.service.restore(), false);
  assert.deepEqual(
    record(host),
    saved,
    "rejection of the new token must not remove the earlier proof",
  );
  assert.equal(await selected.service.restore(), false);
  assert.deepEqual(selected.tokens, ["viewer-b", "viewer-b"]);
  const fresh = client(host);
  assert.equal(await fresh.service.restore(), true);
  assert.deepEqual(fresh.tokens, ["viewer-a"]);
});

test("concurrent first saves use one committed key without invalidating either page-session record", async () => {
  const host = browser();
  const page = browser();
  // IndexedDB is shared by the app origin; each page session owns its sessionStorage.
  Object.defineProperty(page.window, "indexedDB", { value: host.window.indexedDB });
  const a = client(host, { token: "viewer-a" });
  const b = client(page, { token: "viewer-b" });
  await Promise.all([a.service.signIn(), b.service.signIn()]);
  const key = host.key!;
  for (const [fixture, token] of [
    [host, "viewer-a"],
    [page, "viewer-b"],
  ] as const) {
    const fresh = client(fixture);
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, [token]);
  }
  assert.equal(key.extractable, false);
});

test("sign-out cancels pending key creation and a loaded proof before either can install authority", async () => {
  const host = browser();
  const blocked = Promise.withResolvers<void>();
  host.hold = blocked.promise;
  const interactive = client(host);
  const signingIn = interactive.service.signIn();
  const rejected = assert.rejects(signingIn, { code: "sign-in-cancelled" });
  await host.opened;
  interactive.service.signOut();
  blocked.resolve();
  await rejected;
  assert.equal(host.values.size, 0);
  assert.equal(host.key, undefined);
  assert.equal(interactive.service.signedIn, false);
  assert.equal(
    await interactive.service.restore(),
    true,
    "local sign-out retains the accepted private token",
  );
  await client(host).service.signIn();
  const loading = Promise.withResolvers<void>();
  host.hold = loading.promise;
  const fresh = client(host);
  const restore = fresh.service.restore();
  await Promise.resolve();
  fresh.service.signOut();
  loading.resolve();
  assert.equal(await restore, false);
  assert.deepEqual(fresh.tokens, []);
  assert.equal(fresh.service.signedIn, false);
});

test("a bounded blocked or stalled open cannot save late ciphertext after sign-in resolves", async () => {
  for (const failure of ["blocked", "stalled"]) {
    const host = browser();
    const release = Promise.withResolvers<void>();
    host.hold = release.promise;
    host.failure = failure;
    const interactive = client(host);
    await interactive.service.signIn();
    assert.equal(interactive.service.signedIn, true);
    assert.equal(host.values.size, 0);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.values.size, 0);
    assert.equal(host.key, undefined);
    assert.equal(host.closes, 1);
    interactive.service.signOut();
    assert.equal(await interactive.service.restore(), true);
  }
});

/** Pause one real Web Crypto operation, retaining real encryption and key cloning. */
function cryptoGate(
  host: ReturnType<typeof browser>,
  operation: "generateKey" | "encrypt" | "decrypt",
) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const subtle = new Proxy(crypto.subtle, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (property === operation && first) {
          first = false;
          entered.resolve();
          return release.promise.then(() => Reflect.apply(value, target, args));
        }
        return Reflect.apply(value, target, args);
      };
    },
  });
  Object.defineProperty(host.window, "crypto", {
    value: { subtle, getRandomValues: crypto.getRandomValues.bind(crypto) },
    configurable: true,
  });
  return { entered: entered.promise, release: release.resolve };
}

test("sign-out during key generation or encryption never publishes a late proof", async () => {
  for (const operation of ["generateKey", "encrypt"] as const) {
    const host = browser();
    await client(host, { token: "old" }).service.signIn();
    const gate = cryptoGate(host, operation);
    const replacement = client(host, { token: "new" });
    const pending = replacement.service.signIn();
    const rejected = assert.rejects(pending, { code: "sign-in-cancelled" });
    await gate.entered;
    replacement.service.signOut();
    gate.release();
    await rejected;
    assert.equal(host.values.size, 0);
    assert.equal(await client(host).service.restore(), false);
    assert.equal(await replacement.service.restore(), true);
    assert.deepEqual(replacement.tokens, ["new"]);
  }
});

test("new interactive consent supersedes an older save already encrypting", async () => {
  const host = browser();
  const gate = cryptoGate(host, "encrypt");
  let token = "old";
  const tokens: string[] = [];
  const service = createService({
    origin: "https://service.test",
    appId: "a",
    window: host.window,
    fetch: async (input, init) => {
      if (String(input).endsWith("/restore")) {
        tokens.push(JSON.parse(String(init?.body)).restoreToken);
        return sessionResponse();
      }
      if (String(input).endsWith("/redeem")) return sessionResponse({ restoreToken: token });
      return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
    },
  });
  const old = service.signIn();
  const rejected = assert.rejects(old, { code: "sign-in-cancelled" });
  await gate.entered;
  token = "new";
  await service.signIn();
  const saved = record(host);
  gate.release();
  await rejected;
  assert.deepEqual(record(host), saved);
  service.signOut();
  assert.equal(await service.restore(), true);
  assert.deepEqual(tokens, ["new"]);
  const fresh = client(host);
  assert.equal(await fresh.service.restore(), true);
  assert.deepEqual(fresh.tokens, ["new"]);
});

test("a decrypting load cannot select a proof replaced by another Service or survive local sign-out", async () => {
  for (const replace of [true, false]) {
    const host = browser();
    await client(host, { token: "old" }).service.signIn();
    const gate = cryptoGate(host, "decrypt");
    const fresh = client(host);
    const pending = fresh.service.restore();
    await gate.entered;
    if (replace) await client(host, { token: "new" }).service.signIn();
    else fresh.service.signOut();
    gate.release();
    assert.equal(await pending, false);
    assert.deepEqual(fresh.tokens, []);
    assert.equal(fresh.service.signedIn, false);
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, [replace ? "new" : "old"]);
  }
});

test("missing keys and malformed or unauthenticated records resolve locally without a server call", async () => {
  const host = browser();
  await client(host).service.signIn();
  const saved = record(host);
  const noKey = browser();
  noKey.values.set(saved.scope, saved.value);
  assert.equal(await client(noKey).service.restore(), false);
  for (const value of [
    "bad-json",
    "null",
    "[]",
    "[[],[]]",
    JSON.stringify([new Array(12).fill(0), new Array(20).fill(0)]),
  ]) {
    host.values.set(saved.scope, value);
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), false);
    assert.deepEqual(fresh.tokens, []);
  }
});

const independentModule = "../dist/sdk/index.js?reload-coordination";
const independentSdk = (await import(independentModule)) as typeof import("../src/sdk/index.ts");

for (const independentCopy of [false, true]) {
  for (const olderFirst of [false, true]) {
    for (const failedReplacement of [false, true]) {
      test(`latest accepted selection survives cross-Service saves: separate module ${independentCopy}, older finishes first ${olderFirst}, replacement fails ${failedReplacement}`, async () => {
        const host = browser();
        const olderGate = cryptoGate(host, "encrypt");
        const older = client(host, { token: "older" });
        const oldSignIn = older.service.signIn();
        await olderGate.entered;
        const newerGate = cryptoGate(host, "encrypt");
        const newer = client(host, {
          token: "newer",
          factory: independentCopy ? independentSdk.createService : createService,
        });
        const newSignIn = newer.service.signIn();
        await newerGate.entered;
        assert.equal(
          await client(host).service.restore(),
          false,
          "a pending selection is not an issued proof",
        );
        if (olderFirst) {
          olderGate.release();
          await oldSignIn;
        }
        host.failure = failedReplacement ? "save" : "";
        newerGate.release();
        await newSignIn;
        host.failure = "";
        if (!olderFirst) {
          olderGate.release();
          await oldSignIn;
        }
        assert.equal(older.service.signedIn, true);
        assert.equal(newer.service.signedIn, true);
        older.service.signOut();
        newer.service.signOut();
        assert.equal(await older.service.restore(), true);
        assert.equal(await newer.service.restore(), true);
        assert.deepEqual(older.tokens, ["older"]);
        assert.deepEqual(newer.tokens, ["newer"]);
        const fresh = client(host);
        assert.equal(await fresh.service.restore(), !failedReplacement);
        assert.deepEqual(fresh.tokens, failedReplacement ? [] : ["newer"]);
        if (failedReplacement) assert.equal(host.values.size, 0);
      });
    }
  }
}

for (const status of [401, 403]) {
  test(`a restore ${status} during a redemption save cannot produce a signed-out signIn success`, async () => {
    const host = browser();
    const gate = cryptoGate(host, "encrypt");
    let denied = true;
    const selected = client(host, {
      reply: () => (denied ? new Response(null, { status }) : sessionResponse()),
    });
    const signIn = selected.service.signIn().then(
      (value) => value,
      (error: unknown) => error,
    );
    await gate.entered;
    assert.equal(await selected.service.restore(), false);
    assert.equal(selected.service.signedIn, false);
    gate.release();
    const result = await signIn;
    assert.ok(
      result instanceof Error,
      "a signIn cannot resolve successfully after its active credentials were cleared",
    );
    assert.equal(selected.service.signedIn, false);
    assert.equal(host.values.size, status === 403 ? 1 : 0);
    denied = false;
    assert.equal(await selected.service.restore(), status === 403);
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), status === 403);
    assert.deepEqual(fresh.tokens, status === 403 ? ["private-token"] : []);
  });

  test(`late save cleanup after restore ${status} leaves a subsequent sign-in intact`, async () => {
    const host = browser();
    const gate = cryptoGate(host, "encrypt");
    const options = { token: "old", reply: () => new Response(null, { status }) };
    const selected = client(host, options);
    const oldSignIn = selected.service.signIn();
    const rejected = assert.rejects(oldSignIn, { code: "sign-in-cancelled" });
    await gate.entered;
    assert.equal(await selected.service.restore(), false);
    options.token = "new";
    await selected.service.signIn();
    const saved = record(host);
    gate.release();
    await rejected;
    assert.equal(selected.service.signedIn, true);
    assert.deepEqual(record(host), saved);
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, ["new"]);
  });
}

test("an immediate replacement storage failure cannot republish an older pending save", async () => {
  const host = browser();
  const gate = cryptoGate(host, "encrypt");
  const older = client(host, { token: "older" });
  const pending = older.service.signIn();
  await gate.entered;
  host.failure = "save";
  await client(host, { token: "newer" }).service.signIn();
  host.failure = "";
  gate.release();
  await pending;
  assert.equal(older.service.signedIn, true);
  const fresh = client(host);
  assert.equal(await fresh.service.restore(), false);
  assert.deepEqual(fresh.tokens, []);
  assert.equal(host.values.size, 0);
});

test("a pending save remains independent of other app and service selections", async () => {
  for (const options of [{ appId: "other" }, { origin: "https://other.test" }]) {
    const host = browser();
    const gate = cryptoGate(host, "encrypt");
    const first = client(host, { token: "first" });
    const pending = first.service.signIn();
    await gate.entered;
    await client(host, { ...options, token: "other" }).service.signIn();
    gate.release();
    await pending;
    const fresh = client(host);
    assert.equal(await fresh.service.restore(), true);
    assert.deepEqual(fresh.tokens, ["first"]);
    const isolated = client(host, options);
    assert.equal(await isolated.service.restore(), true);
    assert.deepEqual(isolated.tokens, ["other"]);
  }
});

/** Runs the shipped page with the compiled SDK and the storage fixture used by reload tests. */
async function discoveryPage(
  host: ReturnType<typeof browser>,
  read: (viewer: string) => Response | Promise<Response> = (viewer) => Response.json({ viewer }),
) {
  const sdkModule = "../dist/sdk/index.js";
  const sdk = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");
  const page = readFileSync(new URL("../dist/release/example/index.html", import.meta.url), "utf8");
  const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1];
  assert.ok(script);
  let click!: () => Promise<void>;
  let service!: ReturnType<typeof createService>;
  let viewer = 0;
  const result = { textContent: "" };
  runInNewContext(script.replace(/import \{ createService \} from "[^"]+";/, ""), {
    window: { location: { origin: "https://service.test" } },
    document: {
      querySelector: (selector: string) =>
        selector === "#result"
          ? result
          : {
              addEventListener: (_name: string, callback: () => Promise<void>) => {
                click = callback;
              },
            },
    },
    createService: (options: Parameters<typeof createService>[0]) => {
      service = sdk.createService({
        ...options,
        window: host.window,
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/app-sign-ins")
            return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
          if (path.endsWith("/redeem")) {
            const selected = `viewer-${++viewer}`;
            return sessionResponse({
              bearer: selected,
              restoreToken: selected,
              session: { appId: options.appId, userName: selected },
            });
          }
          assert.equal(path, "/v1/discovery");
          const bearer = new Headers(init?.headers).get("Tableau-Service-Authorization");
          assert.ok(bearer);
          assert.ok(bearer.startsWith("Bearer "));
          return read(bearer.slice(7));
        },
      });
      return service;
    },
  });
  return { click, result, service, factory: sdk.createService };
}

test("shipped discovery keeps the current click after an older encrypted save finishes", async () => {
  const host = browser();
  const gate = cryptoGate(host, "encrypt");
  const page = await discoveryPage(host);
  const previous = page.click();
  await gate.entered;
  await page.click();
  assert.deepEqual(JSON.parse(page.result.textContent), { viewer: "viewer-2" });
  gate.release();
  await previous;
  assert.deepEqual(JSON.parse(page.result.textContent), { viewer: "viewer-2" });
  assert.equal(page.service.session?.userName, "viewer-2");
  const restored = client(host, { appId: "discovery-example", factory: page.factory });
  assert.equal(await restored.service.restore(), true);
  assert.deepEqual(restored.tokens, ["viewer-2"]);
});

for (const stage of ["response", "body"] as const) {
  for (const failure of [false, true]) {
    test(`shipped discovery keeps the current click after older ${stage} ${failure ? "failure" : "success"}`, async () => {
      const host = browser();
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<Response>();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const page = await discoveryPage(host, (viewer) => {
        if (viewer !== "viewer-1") return Response.json({ viewer });
        arrived.resolve();
        if (stage === "response") return release.promise;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
            },
          }),
        );
      });
      const previous = page.click();
      await arrived.promise;
      await page.click();
      assert.deepEqual(JSON.parse(page.result.textContent), { viewer: "viewer-2" });
      if (stage === "response") {
        release.resolve(
          failure
            ? Response.json(
                { error: { code: "old-unavailable", message: "older unavailable" } },
                { status: 503 },
              )
            : Response.json({ viewer: "viewer-1" }),
        );
      } else {
        body.enqueue(
          new TextEncoder().encode(
            failure ? "invalid JSON" : JSON.stringify({ viewer: "viewer-1" }),
          ),
        );
        body.close();
      }
      await previous;
      assert.deepEqual(JSON.parse(page.result.textContent), { viewer: "viewer-2" });
      assert.equal(page.service.session?.userName, "viewer-2");
    });
  }
}

test("shipped discovery still publishes the current click's error", async () => {
  const page = await discoveryPage(browser(), () => {
    throw new TypeError("current unavailable");
  });
  await page.click();
  assert.equal(page.result.textContent, "current unavailable");
});
