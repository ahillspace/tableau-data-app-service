import assert from "node:assert/strict";
import test from "node:test";
import { AdminApi, type Dialogs } from "../src/console/dom.ts";
import { newDefinition } from "../src/console/model.ts";
import { Providers } from "../src/console/providers.ts";
import type { DefinitionView } from "../src/contracts/operator.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function editorHarness() {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  class Node {
    value = "";
    checked = false;
    hidden = false;
    disabled = false;
    isConnected = true;
    innerHTML = "";
    textContent = "";
    selectedOptions: { value: string }[] = [];
    children: Node[] = [];
    onclick: ((event?: unknown) => unknown) | null = null;
    addEventListener(): void {}
    focus(): void {}
    closest(): this {
      return this;
    }
    append(node: Node): void {
      this.children.push(node);
    }
    replaceChildren(): void {
      this.innerHTML = "";
    }
  }
  const nodes = new Map<string, Node>();
  const node = (id: string): Node => {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id)!;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: node, createElement: () => new Node() },
  });
  const controls = new Map<string, Node>();
  const control = (name: string): Node => {
    if (!controls.has(name)) controls.set(name, new Node());
    return controls.get(name)!;
  };
  const listeners: (() => void)[] = [];
  const modal = {
    open: false,
    addEventListener(_event: string, listener: () => void) {
      listeners.push(listener);
    },
    close() {
      if (!this.open) return;
      this.open = false;
      for (const listener of listeners) listener();
    },
  };
  const peekListeners: (() => void)[] = [];
  const peek = {
    open: false,
    addEventListener(_event: string, listener: () => void) {
      peekListeners.push(listener);
    },
    close() {
      this.open = false;
      for (const listener of peekListeners) listener();
    },
  };
  const form = {
    elements: { namedItem: control },
    querySelector: (selector: string) => node(selector === '[type="submit"]' ? "submit" : "error"),
    querySelectorAll: () => [],
    oninput: null,
    onsubmit: null,
  } as unknown as HTMLFormElement;
  let editorBody = "";
  const dialogs = {
    modal,
    peek,
    showPeek() {
      peek.open = true;
    },
    open(_title: string, body: string) {
      peek.close();
      modal.open = true;
      if (body.includes('name="displayName"')) {
        editorBody = body;
        controls.clear();
        for (const match of body.matchAll(/<input name="([^"]+)"[^>]*>/g)) {
          control(match[1]!).value = match[0].match(/value="([^"]*)"/)?.[1] ?? "";
          control(match[1]!).checked = match[0].includes("checked");
        }
        for (const match of body.matchAll(/<textarea name="([^"]+)"[^>]*>(.*?)<\/textarea>/gs))
          control(match[1]!).value = match[2]!;
        control("ownership").value = "shared";
        control("placement").value = "bearer";
      }
      return form;
    },
  } as unknown as Dialogs;
  let definition: DefinitionView = {
    ...newDefinition({
      id: "editor-provider",
      displayName: "Original",
      apiHosts: ["https://original.test"],
    }),
    generation: 1,
    version: 1,
    retired: false,
    secrets: {
      clientSecret: { set: false, setAt: null },
      signingPrivateKey: { set: false, setAt: null },
      signingSecret: { set: false, setAt: null },
    },
    credential: { set: false, setAt: null },
    setup: { state: "ready", missing: [], actions: [] },
    connectionCounts: { connected: 1, needsAuthorization: 0, disconnected: 0 },
  };
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  let write: () => Promise<Response> = async () =>
    Response.json(
      { error: { code: "definition-conflict", message: "Review current properties." } },
      { status: 409 },
    );
  let listReads = 0;
  globalThis.fetch = (async (url, init) => {
    if (init?.method !== "GET") {
      writes.push({ method: init!.method!, body: JSON.parse(String(init!.body)) });
      return write();
    }
    const path = String(url);
    if (path.endsWith("/sites")) return Response.json({ sites: [] });
    if (path.endsWith("/definitions")) {
      listReads++;
      return Response.json({ definitions: [definition] });
    }
    return Response.json({ definition });
  }) as typeof fetch;
  const notices: string[] = [];
  const providers = new Providers(
    new AdminApi(),
    dialogs,
    (message) => notices.push(message),
    () => {},
  );
  return {
    control,
    node,
    form,
    modal,
    peek,
    providers,
    notices,
    writes,
    get body() {
      return editorBody;
    },
    get listReads() {
      return listReads;
    },
    get definition() {
      return definition;
    },
    set definition(value: DefinitionView) {
      definition = value;
    },
    set write(value: () => Promise<Response>) {
      write = value;
    },
    async begin() {
      providers.mount();
      await providers.load();
      node("providerContent").onclick!({
        target: {
          closest: () => ({ dataset: { peek: definition.id }, hasAttribute: () => false }),
        },
      });
      await settle();
      node("editProvider").onclick!();
      await settle();
    },
    submit() {
      return form.onsubmit!({ preventDefault() {} } as SubmitEvent);
    },
    restore() {
      globalThis.fetch = savedFetch;
      if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
      else Reflect.deleteProperty(globalThis, "document");
    },
  };
}

test("provider conflict reload preserves public edits and requires review against the latest version", async () => {
  const h = editorHarness();
  try {
    await h.begin();
    h.control("displayName").value = "My edited name";
    h.control("apiHosts").value = "https://edited.test";
    h.control("scopes").value = "read\nwrite";
    h.control("confirmGeneration").checked = true;
    await h.submit();
    assert.equal(h.node("submit").disabled, true);
    h.definition = {
      ...h.definition,
      version: 2,
      generation: 2,
      displayName: "Concurrent name",
      enabled: false,
    };
    await h.node("error").children.at(-1)!.onclick!();
    await settle();
    assert.equal(h.control("displayName").value, "My edited name");
    assert.equal(h.control("apiHosts").value, "https://edited.test");
    assert.equal(h.control("scopes").value, "read\nwrite");
    assert.equal(h.control("enabled").checked, false, "untouched fields use current properties");
    assert.equal(
      h.control("confirmGeneration").checked,
      false,
      "consequences require fresh confirmation",
    );
    assert.match(h.body, /Concurrent name/);
    assert.equal(h.writes.length, 1, "loading properties never resubmits");
    h.control("confirmGeneration").checked = true;
    await h.submit();
    assert.equal(h.writes[1]!.method, "PUT");
    assert.equal(h.writes[1]!.body.expectedVersion, 2);
    assert.equal(h.writes[1]!.body.displayName, "My edited name");
  } finally {
    h.restore();
  }
});

test("dismissed provider saves refresh and report outcomes without taking over later dialogs", async () => {
  for (const outcome of ["saved", "failed", "later-dialog", "signed-out"] as const) {
    const h = editorHarness();
    try {
      await h.begin();
      let complete: ((response: Response) => void) | undefined;
      h.write = () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        });
      h.control("apiHosts").value = "https://changed.test";
      h.control("confirmGeneration").checked = true;
      const pending = h.submit();
      assert.ok(complete);
      h.modal.close();
      if (outcome === "later-dialog") await h.begin();
      if (outcome === "signed-out") h.providers.clear();
      const readsBeforeCompletion = h.listReads;
      h.definition = { ...h.definition, generation: 2, version: 2 };
      complete(
        outcome === "failed"
          ? Response.json(
              { error: { code: "request-failed", message: "Try again later." } },
              { status: 503 },
            )
          : Response.json({ definition: h.definition }),
      );
      await pending;
      if (outcome === "signed-out") {
        assert.equal(h.listReads, readsBeforeCompletion);
        assert.deepEqual(h.notices, []);
      } else if (outcome === "failed") {
        assert.match(h.notices.join(" "), /editor-provider.*did not complete.*Try again later/);
      } else {
        assert.equal(h.listReads, readsBeforeCompletion + 1);
        assert.match(h.node("providerContent").innerHTML, /class="num">2<\/td>/);
        if (outcome === "later-dialog") {
          assert.equal(h.modal.open, true, "the new editor remains open");
          assert.deepEqual(h.notices, [], "outcome waits until it can be seen");
          h.modal.close();
        }
        assert.match(h.notices.join(" "), /editor-provider.*saved/);
      }
    } finally {
      h.restore();
    }
  }
});
