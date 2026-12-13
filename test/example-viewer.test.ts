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
  focus() {}
  close() {
    this.hidden = true;
  }
  click() {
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

async function mount(app: "github" | "slack", entry: "request" | "pager" | "events" | "idle") {
  const nodes = new Map<string, Element>();
  const node = (id: string) => {
    if (!nodes.has(id))
      nodes.set(
        id,
        ["repository", "branch", "pull", "definition"].includes(id) ? new Select() : new Element(),
      );
    return nodes.get(id)!;
  };
  let expired = false;
  let restores = 0;
  let signIns = 0;
  let restoreDenied = false;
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
        ownership: "personal",
        status: "connected",
        setup: { credential: true, oauth: false },
        account: { id: restores ? "b" : "a", name: restores ? "Account B" : "Account A" },
      },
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
    if (path.endsWith("/definitions")) return Response.json(definitions());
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
  assert.equal(calls.length, 0, "fresh page load does not fetch using ambient browser identity");
  assert.equal(node("sign-in").hidden, false);
  node("sign-in").click();
  await settle();
  assert.match(node("identity").textContent, /Viewer A/);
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
    expire: () => {
      expired = true;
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
