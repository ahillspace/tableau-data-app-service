import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { sessionResponse } from "./support/sdk.ts";

class Element {
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  returnValue = "";
  files?: File[];
  children: Element[] = [];
  onclick?: () => void;
  onchange?: () => void;
  listeners = new Map<string, () => void>();
  get options() {
    return this.children;
  }
  append(...children: Element[]) {
    this.children.push(...children);
  }
  prepend(child: Element) {
    this.children.unshift(child);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  querySelectorAll() {
    return [];
  }
  addEventListener(name: string, callback: () => void) {
    this.listeners.set(name, callback);
  }
  keyDown(key: string, isComposing = false, repeat = false) {
    const listener = this.listeners.get("keydown");
    if (listener)
      Reflect.apply(listener, this, [{ key, isComposing, repeat, preventDefault() {} }]);
  }
  reportValidity() {
    return true;
  }
  focus() {}
  close() {
    this.hidden = true;
  }
  click() {
    if (this.disabled) return;
    this.onclick?.();
    this.listeners.get("click")?.();
  }
}
class Select extends Element {}
class Option extends Element {
  constructor(text: string, value: string) {
    super();
    this.textContent = text;
    this.value = value;
  }
}

/** Seeds a normal reload proof; this page only reads the saved selection. */
async function savedRestore() {
  const scope = JSON.stringify(["tdas.restore.v1", "https://service.test", "a"]);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
    key,
    new TextEncoder().encode("fixture-restore-token"),
  );
  const record = JSON.stringify([Array.from(iv), Array.from(new Uint8Array(encrypted))]);
  return {
    origin: "https://app.test",
    crypto,
    sessionStorage: { getItem: (name: string) => (name === scope ? record : null) },
    indexedDB: {
      open() {
        const request = {
          onsuccess() {},
          result: {
            close() {},
            transaction() {
              const read = { result: key, onsuccess() {} };
              const transaction = {
                oncomplete() {},
                abort() {},
                objectStore: () => ({ get: () => read }),
              };
              queueMicrotask(() => {
                read.onsuccess();
                transaction.oncomplete();
              });
              return transaction;
            },
          },
        };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    },
  };
}

async function mount(
  app: "github" | "slack",
  entry: "request" | "pager" | "events" | "idle",
  initial: {
    restore?: boolean;
    definitionsFailure?: "http" | "network";
    slackPair?: boolean;
  } = {},
) {
  const nodes = new Map<string, Element>();
  const node = (id: string) => {
    if (!nodes.has(id)) {
      const element = ["repository", "branch", "pull", "definition"].includes(id)
        ? new Select()
        : new Element();
      element.disabled = ["send", "upload", "events"].includes(id);
      nodes.set(id, element);
    }
    return nodes.get(id)!;
  };
  let expired = false;
  let restores = 0;
  let signIns = 0;
  let restoreDenied = false;
  let definitionsFailure = initial.definitionsFailure;
  let proofHash: string | undefined;
  const calls: string[] = [];
  let held:
    | {
        path: string;
        response: ReturnType<typeof Promise.withResolvers<Response>>;
        started: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const definitions = () => ({
    definitions: [
      {
        id: "example",
        displayName: "Example",
        ownership: initial.slackPair ? "shared" : "personal",
        status: "connected",
        setup: { credential: true, oauth: false },
        account: { id: restores ? "b" : "a", name: restores ? "Account B" : "Account A" },
      },
      ...(initial.slackPair
        ? [
            {
              id: "unused",
              displayName: "Personal Slack",
              ownership: "personal",
              status: "connected",
              setup: { credential: true, oauth: false },
            },
          ]
        : []),
    ],
  });
  const bundled = await build({
    entryPoints: [`examples/${app}/app.ts`],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
  });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (held?.path === path) {
      const pending = held;
      held = undefined;
      pending.started.resolve();
      return pending.response.promise;
    }
    if (path === "/v1/app-sign-ins") {
      proofHash = JSON.parse(String(init?.body)).proofHash;
      return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
    }
    if (path.endsWith("/redeem")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.code, "completion");
      assert.equal(createHash("sha256").update(body.proof).digest("base64url"), proofHash);
      const user = ++signIns === 1 ? "a" : "b";
      return sessionResponse({
        restoreToken: "fixture-restore-token",
        session: {
          userName: user === "a" ? "Viewer A" : "Viewer B",
          identity: { deploymentId: "cloud", siteId: "site", userId: user },
        },
      });
    }
    if (path.endsWith("/restore")) {
      restores++;
      if (restoreDenied) return new Response(null, { status: 401 });
      assert.equal(JSON.parse(String(init?.body)).restoreToken, "fixture-restore-token");
      return sessionResponse({
        bearer: "b",
        session: {
          userName: "Viewer B",
          siteContentUrl: "site",
          identity: { deploymentId: "cloud", siteId: "site", userId: "b" },
        },
      });
    }
    if (
      expired &&
      (entry === "request" ||
        path.endsWith("/auth.test") ||
        path.includes("/branches") ||
        path.includes("/events/"))
    )
      return Response.json(
        { error: { code: "sign-in-required" } },
        { status: 401, headers: { "tableau-service-error": "1" } },
      );
    if (path.endsWith("/definitions")) {
      const failure = definitionsFailure;
      definitionsFailure = undefined;
      if (failure === "network") throw new TypeError("Definitions temporarily unavailable");
      if (failure === "http")
        return Response.json(
          { error: { code: "unavailable", message: "Definitions temporarily unavailable" } },
          { status: 503 },
        );
      return Response.json(definitions());
    }
    if (path.endsWith("/files.completeUploadExternal"))
      return Response.json({ ok: true, files: [{ id: "F1" }] });
    if (path.endsWith("/user/repos"))
      return Response.json([{ full_name: "a/repo", default_branch: "main", private: true }]);
    return Response.json([]);
  };
  const messages = new Set<(event: MessageEvent) => void>();
  const popup = {
    closed: false,
    close() {
      this.closed = true;
    },
    location: {
      set href(_value: string) {
        queueMicrotask(() => {
          for (const listener of [...messages])
            listener({
              origin: "https://service.test",
              source: popup,
              data: { type: "tableau-service:sign-in", transactionId: "tx", code: "completion" },
            } as unknown as MessageEvent);
        });
      },
    },
  };
  const saved = initial.restore ? await savedRestore() : {};
  runInNewContext(bundled.outputFiles[0]!.text, {
    EXAMPLE_CONFIGURATION: {
      serviceOrigin: "https://service.test",
      appId: "a",
      definitionId: "example",
      botDefinition: "example",
      userDefinition: "unused",
    },
    document: { getElementById: node, createElement: () => new Element() },
    window: {
      ...saved,
      location: { href: "https://app.test" },
      document: { referrer: "" },
      open: () => {
        popup.closed = false;
        return popup;
      },
      addEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
        messages.add(listener),
      removeEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
        messages.delete(listener),
    },
    HTMLElement: Element,
    HTMLSelectElement: Select,
    Option,
    fetch,
    URL,
    URLSearchParams,
    Headers,
    Response,
    Request,
    AbortController,
    AbortSignal,
    TextDecoder,
    TextEncoder,
    ReadableStream,
    crypto,
    btoa,
    atob,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  await settle();
  if (!initial.restore) {
    assert.equal(calls.length, 0, "fresh page load does not fetch using ambient browser identity");
    assert.equal(node("sign-in").hidden, false);
    node("sign-in").click();
    await settle();
  }
  assert.match(node("identity").textContent, initial.restore ? /Viewer B/ : /Viewer A/);
  node("method").value = "GET";
  node("path").value = "/auth.test";
  node("definition").value = "example";
  expired = entry !== "idle";
  if (entry === "idle") {
    // The caller starts and releases the held action explicitly.
  } else if (app === "github") {
    if (entry === "pager") {
      node("repository").value = "a/repo";
      node("repository").onchange!();
    } else node("reload").click();
  } else if (entry === "events") node("events").click();
  else node("send").click();
  await settle();
  return {
    node,
    calls,
    settle,
    definitions,
    requireSignIn: () => {
      expired = true;
      restoreDenied = true;
      node("send").click();
    },
    expire: (denyRestore = false) => {
      expired = true;
      restoreDenied = denyRestore;
      node("events").click();
    },
    holdNext: (path: string) => {
      const response = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      held = { path, response, started };
      return { started: started.promise, release: response.resolve };
    },
  };
}

for (const [app, entry] of [
  ["github", "request"],
  ["github", "pager"],
  ["slack", "request"],
  ["slack", "events"],
] as const) {
  test(`${app} ${entry} recovery shows the new viewer and clears old account controls`, async () => {
    const { node, calls } = await mount(app, entry);
    assert.match(node("identity").textContent, /Viewer B/);
    assert.doesNotMatch(node("identity").textContent, /Viewer A/);
    if (app === "github") {
      assert.equal(node("workspace").hidden, true);
      assert.equal(node("token").hidden, true);
      assert.equal(node("reload").hidden, false);
    } else {
      assert.equal(node("send").disabled, true);
      assert.equal(node("definitions").children.length, 0);
      assert.equal(node("retry-session").hidden, false);
    }
    assert.equal(calls.filter((path) => path.endsWith("/redeem")).length, 1);
    assert.equal(calls.filter((path) => path.endsWith("/restore")).length, 1);
  });
}

for (const recovered of [false, true]) {
  for (const branchesFail of [false, true]) {
    test(`GitHub clears old commits while selecting a repository ${recovered ? "after viewer recovery" : "normally"}, including ${branchesFail ? "failed" : "successful"} branch loading`, {
      timeout: 10_000,
    }, async (t) => {
      const h = await mount("github", "idle");
      const repos = h.holdNext("/v1/native/example/user/repos");
      h.node("reload").click();
      await repos.started;
      repos.release(
        Response.json(
          ["a/repo", "b/repo"].map((full_name) => ({
            full_name,
            default_branch: "main",
            private: true,
          })),
        ),
      );
      await t.waitFor(() => assert.equal(h.node("reload").disabled, false), { timeout: 2_000 });
      const oldBranches = h.holdNext("/v1/native/example/repos/a/repo/branches");
      h.node("repository").value = "a/repo";
      h.node("repository").onchange!();
      await oldBranches.started;
      const oldCommits = h.holdNext("/v1/native/example/repos/a/repo/commits");
      oldBranches.release(Response.json([{ name: "main" }]));
      await oldCommits.started;
      oldCommits.release(
        Response.json([{ sha: "old-sha", commit: { message: "Account A commit", author: null } }], {
          headers: {
            Link: '<https://api.github.com/repos/a/repo/commits?page=2>; rel="next"',
          },
        }),
      );
      await t.waitFor(
        () => {
          assert.equal(h.node("reload").disabled, false);
          assert.equal(h.node("commits").children[0]?.textContent, "Account A commit");
          assert.equal(h.node("more-commits").hidden, false);
        },
        { timeout: 2_000 },
      );

      if (recovered) {
        const definitions = h.holdNext("/v1/definitions");
        h.node("reload").click();
        await definitions.started;
        definitions.release(
          Response.json(
            { error: { code: "sign-in-required" } },
            { status: 401, headers: { "tableau-service-error": "1" } },
          ),
        );
        await t.waitFor(
          () => {
            assert.equal(h.node("reload").disabled, false);
            assert.match(h.node("identity").textContent, /Viewer B.*Reload the account/);
          },
          { timeout: 2_000 },
        );
        assert.equal(h.node("workspace").hidden, true);
        assert.equal(h.node("repository").children.length, 0);
        const callsBeforeReload = h.calls.length;
        const newRepos = h.holdNext("/v1/native/example/user/repos");
        h.node("reload").click();
        await newRepos.started;
        newRepos.release(
          Response.json([{ full_name: "b/repo", default_branch: "main", private: true }]),
        );
        await t.waitFor(() => assert.equal(h.node("reload").disabled, false), { timeout: 2_000 });
        assert.ok(h.calls.length > callsBeforeReload);
        assert.equal(h.node("workspace").hidden, false);
      }

      const branches = h.holdNext("/v1/native/example/repos/b/repo/branches");
      h.node("repository").value = "b/repo";
      h.node("repository").onchange!();
      await branches.started;
      assert.equal(h.node("repo-content").hidden, false);
      assert.equal(h.node("commits").children.length, 0);
      assert.equal(h.node("more-commits").hidden, true);
      if (branchesFail) {
        branches.release(Response.json({ message: "Branches unavailable" }, { status: 503 }));
        await t.waitFor(() => assert.equal(h.node("reload").disabled, false), { timeout: 2_000 });
        assert.match(h.node("branch").children[0]!.textContent, /Branches unavailable/);
        assert.equal(
          h.node("commits").children.some((row) => row.textContent === "Account A commit"),
          false,
        );
        assert.equal(h.node("more-commits").hidden, true);
      } else {
        const commits = h.holdNext("/v1/native/example/repos/b/repo/commits");
        branches.release(Response.json([{ name: "main" }]));
        await commits.started;
        assert.equal(h.node("commits").children.length, 0);
        assert.equal(h.node("more-commits").hidden, true);
        commits.release(
          Response.json([
            { sha: "new-sha", commit: { message: "Repository B commit", author: null } },
          ]),
        );
        await t.waitFor(
          () => {
            assert.equal(h.node("reload").disabled, false);
            assert.equal(h.node("commits").children[0]?.textContent, "Repository B commit");
          },
          { timeout: 2_000 },
        );
        assert.equal(h.node("more-commits").hidden, true);
      }
      assert.equal(h.calls.filter((path) => path.endsWith("/redeem")).length, 1);
      assert.equal(h.calls.filter((path) => path.endsWith("/restore")).length, Number(recovered));
    });
  }
}

test("Slack offers sign-in and clears account controls when Events cannot renew the session", async () => {
  const h = await mount("slack", "idle");
  h.expire(true);
  await h.settle();
  assert.equal(h.calls.filter((path) => path.endsWith("/restore")).length, 1);
  assert.equal(h.node("status").textContent, "Sign in with Tableau to continue.");
  assert.equal(h.node("sign-in").hidden, false);
  assert.doesNotMatch(h.node("identity").textContent, /Viewer A/);
  assert.equal(h.node("definitions").children.length, 0);
  assert.equal(h.node("definition").children.length, 0);
  for (const control of ["send", "upload", "events"]) assert.equal(h.node(control).disabled, true);
  assert.equal(h.node("retry-session").hidden, true);
  assert.match(h.node("event-log").children[0]!.textContent, /sign-in-required/);
  h.node("sign-in").click();
  await h.settle();
  assert.match(h.node("identity").textContent, /Viewer B/);
  assert.equal(h.node("sign-in").hidden, true);
  assert.equal(h.node("send").disabled, false);
});

for (const action of ["send", "upload"] as const) {
  test(`Slack replaces pending ${action} progress when Events requires sign-in`, async () => {
    const h = await mount("slack", "idle");
    const pending = h.holdNext(
      action === "send"
        ? "/v1/native/example/auth.test"
        : "/v1/native/example/files.getUploadURLExternal",
    );
    if (action === "upload") h.node("upload-file").files = [new File(["data"], "report.csv")];
    h.node(action).click();
    await pending.started;
    assert.match(h.node("status").textContent, action === "send" ? /Sending/ : /Uploading/);
    h.expire(true);
    await h.settle();
    assert.equal(h.node("status").textContent, "Sign in with Tableau to continue.");
    assert.equal(h.node("sign-in").hidden, false);
    pending.release(
      Response.json(
        action === "send"
          ? { old: "Account A" }
          : { ok: true, file_id: "F1", upload_url: "https://files.slack.com/upload/v1/ABC" },
      ),
    );
    await h.settle();
    assert.equal(h.node("status").textContent, "Sign in with Tableau to continue.");
    assert.equal(h.node("response").textContent, "");
    assert.equal(h.node("upload-status").textContent, "");
    for (const control of ["send", "upload", "events"])
      assert.equal(h.node(control).disabled, true);
    assert.equal(
      h.calls.some(
        (path) => path.includes("/upload/v1/") || path.endsWith("/files.completeUploadExternal"),
      ),
      false,
    );
  });
}

test("Slack keeps its signed-in controls when Events is disabled", async () => {
  const h = await mount("slack", "idle");
  const stream = h.holdNext("/v1/events/stream");
  h.node("events").click();
  await stream.started;
  stream.release(Response.json({ error: { code: "not-found" } }, { status: 404 }));
  await h.settle();
  assert.match(h.node("identity").textContent, /Viewer A/);
  assert.equal(h.node("sign-in").hidden, true);
  assert.equal(h.node("definitions").children.length, 1);
  for (const control of ["send", "upload", "events"]) assert.equal(h.node(control).disabled, false);
  assert.equal(h.node("events").textContent, "Listen for events");
  assert.equal(h.node("status").textContent, "Ready.");
  assert.match(h.node("event-log").children[0]!.textContent, /not-found/);
});

for (const action of ["disconnect", "refresh", "send", "upload"] as const) {
  test(`Slack discards delayed ${action} results after Events changes the viewer`, async () => {
    const h = await mount("slack", "idle");
    const path =
      action === "disconnect"
        ? "/v1/definitions/example/connection"
        : action === "refresh"
          ? "/v1/definitions"
          : action === "send"
            ? "/v1/native/example/auth.test"
            : "/v1/native/example/files.getUploadURLExternal";
    const pending = h.holdNext(path);
    const oldDefinitions = h.definitions();
    if (action === "refresh" || action === "disconnect") {
      const controls = h.node("definitions").children[0]!.children[2]!.children;
      const disconnect = controls.find((control) => control.textContent === "Disconnect");
      assert.ok(disconnect);
      disconnect.click();
    } else if (action === "send") h.node("send").click();
    else {
      h.node("upload-file").files = [new File(["data"], "report.csv")];
      h.node("upload").click();
    }
    await pending.started;
    h.expire();
    await h.settle();
    assert.match(h.node("identity").textContent, /Viewer B/);
    const definitionRequests = h.calls.filter((call) => call === "/v1/definitions").length;
    const recoveryStatus = h.node("status").textContent;
    const recoveryUploadStatus = h.node("upload-status").textContent;
    pending.release(
      Response.json(
        action === "refresh"
          ? oldDefinitions
          : action === "send"
            ? { old: "Account A" }
            : { ok: true, file_id: "F1", upload_url: "https://files.slack.com/upload/v1/ABC" },
      ),
    );
    await h.settle();
    assert.equal(h.calls.filter((call) => call === "/v1/definitions").length, definitionRequests);
    assert.equal(h.node("send").disabled, true);
    assert.equal(h.node("upload").disabled, true);
    assert.equal(h.node("events").disabled, true);
    assert.equal(h.node("definitions").children.length, 0);
    assert.equal(h.node("response").textContent, "");
    assert.equal(h.node("status").textContent, recoveryStatus);
    assert.doesNotMatch(recoveryStatus, /Sending|Uploading/);
    assert.doesNotMatch(recoveryUploadStatus, /Uploading/);
    assert.equal(
      h.calls.some(
        (call) => call.includes("/upload/v1/") || call.endsWith("/files.completeUploadExternal"),
      ),
      false,
    );
    h.node("retry-session").click();
    await h.settle();
    assert.match(h.node("identity").textContent, /Viewer B/);
    assert.equal(h.node("send").disabled, false);
    assert.equal(h.node("upload").disabled, false);
    assert.equal(h.node("events").disabled, false);
    assert.match(h.node("definitions").children[0]!.children[1]!.textContent, /Account B/);
  });
}

for (const phase of ["prepare", "transfer"] as const) {
  test(`Slack cancels a pending upload ${phase} after expiry and a new interactive sign-in`, async () => {
    const h = await mount("slack", "idle");
    let pending = h.holdNext("/v1/native/example/files.getUploadURLExternal");
    h.node("upload-file").files = [new File(["data"], "report.csv")];
    h.node("upload").click();
    await pending.started;
    if (phase === "transfer") {
      const preparation = pending;
      pending = h.holdNext("/v1/native/example/upload/v1/ABC");
      preparation.release(
        Response.json({
          ok: true,
          file_id: "F1",
          upload_url: "https://files.slack.com/upload/v1/ABC",
        }),
      );
      await pending.started;
    }
    h.requireSignIn();
    await h.settle();
    assert.equal(h.node("sign-in").hidden, false);
    h.node("sign-in").click();
    await h.settle();
    assert.match(h.node("identity").textContent, /Viewer B/);
    const response = h.node("response").textContent;
    const status = h.node("status").textContent;
    pending.release(
      phase === "prepare"
        ? Response.json({
            ok: true,
            file_id: "F1",
            upload_url: "https://files.slack.com/upload/v1/ABC",
          })
        : new Response("OK"),
    );
    await h.settle();
    assert.equal(
      h.calls.some((call) => call.endsWith("/files.completeUploadExternal")),
      false,
    );
    if (phase === "prepare")
      assert.equal(
        h.calls.some((call) => call.includes("/upload/v1/")),
        false,
      );
    assert.equal(h.node("response").textContent, response);
    assert.equal(h.node("status").textContent, status);
    assert.doesNotMatch(h.node("upload-status").textContent, /Uploading|Uploaded/);
    assert.equal(h.node("upload").disabled, false);
  });
}

for (const restore of [false, true]) {
  for (const definitionsFailure of ["http", "network"] as const) {
    test(`Slack retries a ${definitionsFailure} definitions failure after ${restore ? "startup restore" : "interactive sign-in"}`, async () => {
      const h = await mount("slack", "idle", { restore, definitionsFailure });
      assert.equal(h.node("sign-in").hidden, true);
      assert.equal(h.node("retry-session").hidden, false);
      assert.equal(h.node("retry-session").textContent, "Reload account");
      assert.match(h.node("status").textContent, /Definitions temporarily unavailable/);
      assert.equal(h.node("definitions").children.length, 0);
      assert.equal(h.node("send").disabled, true);
      assert.equal(h.node("upload").disabled, true);
      assert.equal(h.node("events").disabled, true);
      const authenticationCalls = h.calls.filter((call) => call !== "/v1/definitions");
      h.node("retry-session").click();
      await h.settle();
      assert.equal(h.node("retry-session").hidden, true);
      assert.equal(h.node("sign-in").hidden, true);
      assert.equal(h.node("send").disabled, false);
      assert.equal(h.node("upload").disabled, false);
      assert.equal(h.node("events").disabled, false);
      assert.equal(h.node("definitions").children.length, 1);
      assert.equal(h.node("status").textContent, "Ready.");
      assert.deepEqual(
        h.calls.filter((call) => call !== "/v1/definitions"),
        authenticationCalls,
      );
      assert.equal(h.calls.filter((call) => call === "/v1/definitions").length, 2);
    });
  }
}

for (const phase of ["prepare", "transfer", "complete"] as const) {
  for (const succeeds of [true, false]) {
    test(`Slack keeps Upload disabled during ${phase} across a personal disconnect, then recovers after ${succeeds ? "success" : "failure"}`, async () => {
      const h = await mount("slack", "idle", { slackPair: true });
      let pending = h.holdNext("/v1/native/example/files.getUploadURLExternal");
      h.node("upload-file").files = [new File(["data"], "report.csv")];
      h.node("upload").click();
      await pending.started;
      if (phase !== "prepare") {
        const preparation = pending;
        pending = h.holdNext("/v1/native/example/upload/v1/ABC");
        preparation.release(
          Response.json({
            ok: true,
            file_id: "F1",
            upload_url: "https://files.slack.com/upload/v1/ABC",
          }),
        );
        await pending.started;
      }
      if (phase === "complete") {
        const transfer = pending;
        pending = h.holdNext("/v1/native/example/files.completeUploadExternal");
        transfer.release(new Response("OK"));
        await pending.started;
      }
      const controls = h.node("definitions").children[1]!.children[2]!.children;
      const disconnect = controls.find((control) => control.textContent === "Disconnect");
      assert.ok(disconnect);
      disconnect.click();
      await h.settle();
      assert.equal(h.calls.filter((path) => path === "/v1/definitions").length, 2);
      assert.equal(h.node("upload").disabled, true);
      h.node("upload").click();
      assert.equal(
        h.calls.filter((path) => path.endsWith("/files.getUploadURLExternal")).length,
        1,
      );
      pending.release(
        !succeeds
          ? new Response(null, { status: 500 })
          : phase === "prepare"
            ? Response.json({
                ok: true,
                file_id: "F1",
                upload_url: "https://files.slack.com/upload/v1/ABC",
              })
            : phase === "transfer"
              ? new Response("OK")
              : Response.json({ ok: true, files: [{ id: "F1" }] }),
      );
      await h.settle();
      assert.equal(h.node("upload").disabled, false);
      assert.match(h.node("upload-status").textContent, succeeds ? /Uploaded F1/ : /failed during/);
      assert.equal(
        h.calls.filter((path) => path.endsWith("/files.completeUploadExternal")).length,
        succeeds || phase === "complete" ? 1 : 0,
      );
      h.node("upload").click();
      await h.settle();
      assert.equal(
        h.calls.filter((path) => path.endsWith("/files.getUploadURLExternal")).length,
        2,
      );
      assert.equal(h.node("upload").disabled, false);
    });
  }
}

for (const action of ["click", "Enter"] as const) {
  test(`Slack stores a personal token with ${action} and clears it immediately`, async () => {
    const h = await mount("slack", "idle");
    h.node("definitions").children[0]!.children[2]!.children[0]!.click();
    assert.equal(h.node("token-form").hidden, false);
    h.node("slack-token").value = "synthetic-token";
    const request = h.holdNext("/v1/definitions/example/credential");
    if (action === "click") h.node("token-store").click();
    else h.node("slack-token").keyDown("Enter");
    assert.equal(h.node("slack-token").value, "");
    assert.equal(h.node("token-form").hidden, true);
    await request.started;
    request.release(Response.json({ connected: true }));
    await h.settle();
    assert.equal(h.node("status").textContent, "Your Slack token is stored.");
  });
}

test("Slack path Enter sends one POST per press, ignores composition and respects a disabled request", async () => {
  const h = await mount("slack", "idle");
  h.node("method").value = "POST";
  h.node("path").value = "/chat.postMessage";
  h.node("body").value = '{"channel":"C1","text":"Synthetic"}';
  const sent = () => h.calls.filter((path) => path.endsWith("/chat.postMessage")).length;
  h.node("path").keyDown("Enter", true);
  assert.equal(sent(), 0);
  h.node("path").keyDown("Enter");
  h.node("path").keyDown("Enter", false, true);
  h.node("path").keyDown("Enter", false, true);
  await h.settle();
  assert.equal(sent(), 1);
  h.node("path").keyDown("Enter");
  await h.settle();
  assert.equal(sent(), 2);
  h.node("send").disabled = true;
  h.node("path").keyDown("Enter");
  await h.settle();
  assert.equal(sent(), 2);
});

for (const result of [
  { ok: false, error: "missing_scope" },
  { ok: true, channel: "C1", ts: "synthetic" },
]) {
  test(`Slack displays a submitted POST ${result.ok ? "success" : "error"} after the method selection changes to HEAD`, async () => {
    const h = await mount("slack", "idle");
    h.node("method").value = "POST";
    h.node("body").value = "{}";
    const request = h.holdNext("/v1/native/example/auth.test");
    h.node("send").click();
    await request.started;
    h.node("method").value = "HEAD";
    request.release(Response.json(result));
    await h.settle();
    assert.match(h.node("status").textContent, /Slack answered 200/);
    assert.ok(h.node("response").textContent.includes(JSON.stringify(result)));
  });
}
