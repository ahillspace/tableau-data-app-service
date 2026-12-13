import assert from "node:assert/strict";
import test from "node:test";
import { AdminApi, type Dialogs } from "../src/console/dom.ts";
import { newDefinition } from "../src/console/model.ts";
import { Providers } from "../src/console/providers.ts";
import type { DefinitionView } from "../src/contracts/operator.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function editorHarness(
  sites = ["site-a", "site-b", "site-c"].map((id) => ({
    id,
    deploymentId: "synthetic",
    contentUrl: id,
    enabled: true,
  })),
) {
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
    prepend(node: Node): void {
      this.children.unshift(node);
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
  const peek = {
    open: false,
    addEventListener(): void {},
    close() {
      this.open = false;
    },
  };
  let form: HTMLFormElement;
  const replaceForm = () => {
    if (form) {
      form.onsubmit = null;
      form.oninput = null;
    }
    for (const control of controls.values()) control.isConnected = false;
    controls.clear();
    node("modalFoot").children = [];
    node("submit").isConnected = false;
    const submit = new Node();
    const error = new Node();
    nodes.set("submit", submit);
    nodes.set("error", error);
    form = {
      elements: { namedItem: control },
      querySelector: (selector: string) => (selector === '[type="submit"]' ? submit : error),
      querySelectorAll: () => [],
      oninput: null,
      onsubmit: null,
    } as unknown as HTMLFormElement;
  };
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
      replaceForm();
      editorBody = body;
      if (body.includes('name="displayName"')) {
        for (const match of body.matchAll(/<input name="([^"]+)"[^>]*>/g)) {
          control(match[1]!).value = match[0].match(/value="([^"]*)"/)?.[1] ?? "";
          control(match[1]!).checked = match[0].includes("checked");
        }
        for (const match of body.matchAll(/<textarea name="([^"]+)"[^>]*>(.*?)<\/textarea>/gs))
          control(match[1]!).value = match[2]!;
        const audience = body.match(/<select name="audience"[^>]*>(.*?)<\/select>/s)?.[1] ?? "";
        control("audience").selectedOptions = [
          ...audience.matchAll(/<option value="([^"]+)" selected/g),
        ].map((match) => ({ value: match[1]! }));
        for (const name of ["ownership", "placement"]) {
          const options = body.match(
            new RegExp(`<select name="${name}"[^>]*>(.*?)</select>`, "s"),
          )![1]!;
          control(name).value = options.match(/<option value="([^"]+)" selected/)![1]!;
        }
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
  let failRead: string | undefined;
  let readBarrier: { path: string; wait: Promise<void> } | undefined;
  globalThis.fetch = (async (url, init) => {
    if (init?.method !== "GET") {
      writes.push({ method: init!.method!, body: JSON.parse(String(init!.body)) });
      return write();
    }
    const path = String(url);
    if (readBarrier && path.endsWith(readBarrier.path)) await readBarrier.wait;
    if (failRead && path.endsWith(failRead)) {
      failRead = undefined;
      return Response.json(
        { error: { code: "request-failed", message: "Temporary read failure." } },
        { status: 503 },
      );
    }
    if (path.endsWith("/sites")) return Response.json({ sites });
    if (path.endsWith("/catalog")) return Response.json({ templates: [] });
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
  const editField = (name: string, value: string) => {
    control(name).value = value;
    form.oninput!({ target: control(name) } as unknown as InputEvent);
  };
  return {
    control,
    editField,
    node,
    modal,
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
    failNextRead(path: string) {
      failRead = path;
    },
    pauseRead(path: string) {
      let resume!: () => void;
      readBarrier = {
        path,
        wait: new Promise<void>((resolve) => {
          resume = resolve;
        }),
      };
      return resume;
    },
    async begin(create = false) {
      providers.mount();
      await providers.load();
      if (create) {
        node("add").onclick!();
        await settle();
        node("modalFoot").children[0]!.onclick!();
        await settle();
        return;
      }
      node("providerContent").onclick!({
        target: {
          closest: () => ({ dataset: { peek: definition.id }, hasAttribute: () => false }),
        },
      });
      await settle();
      node("editProvider").onclick!();
      await settle();
    },
    editAdvanced(value: string) {
      editField("advanced", value);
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
    for (const path of ["/definitions/editor-provider", "/sites"]) {
      h.failNextRead(path);
      const recovery = h.node("error").children.at(-1)!;
      await recovery.onclick!();
      await settle();
      assert.equal(
        h.control("displayName").value,
        "My edited name",
        `${path} failure preserves name`,
      );
      assert.equal(h.control("apiHosts").value, "https://edited.test");
      assert.equal(h.control("scopes").value, "read\nwrite");
      assert.equal(h.node("submit").disabled, true, "stale draft remains locked");
      assert.equal(recovery.disabled, false, "failed read can be retried");
      await h.submit();
      assert.equal(h.writes.length, 1, "failed reload cannot resubmit a stale version");
    }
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
    h.write = async () => Response.json({ definition: h.definition });
    await h.submit();
    assert.equal(h.writes[1]!.method, "PUT");
    assert.equal(h.writes[1]!.body.expectedVersion, 2);
    assert.equal(h.writes[1]!.body.displayName, "My edited name");
    assert.deepEqual(h.writes[1]!.body.apiHosts, ["https://edited.test"]);
    assert.deepEqual(h.writes[1]!.body.scopes, ["read", "write"]);
    assert.equal(h.writes[1]!.body.enabled, false);
  } finally {
    h.restore();
  }
});

test("conflict recovery preserves untouched saved names and trims distinct name edits", async () => {
  for (const renamed of [false, true]) {
    const h = editorHarness();
    try {
      h.definition = { ...h.definition, displayName: "Quarterly reports " };
      await h.begin();
      assert.equal(h.control("displayName").value, "Quarterly reports ");
      h.control("scopes").value = "read";
      if (renamed) h.control("displayName").value = " My edited name ";
      await h.submit();
      assert.equal(h.writes[0]!.method, "PATCH");
      assert.equal(h.writes[0]!.body.expectedVersion, 1);
      assert.deepEqual(h.writes[0]!.body.scopes, ["read"]);
      if (renamed) assert.equal(h.writes[0]!.body.displayName, "My edited name");
      else assert.equal(Object.hasOwn(h.writes[0]!.body, "displayName"), false);
      h.definition = { ...h.definition, displayName: "Weekly reports", version: 2 };
      await h.node("error").children.at(-1)!.onclick!();
      await settle();
      assert.equal(h.control("displayName").value, renamed ? "My edited name" : "Weekly reports");
      assert.equal(h.control("scopes").value, "read");
      assert.match(h.body, /Weekly reports/);
      h.write = async () => Response.json({ definition: h.definition });
      await h.submit();
      assert.equal(h.writes[1]!.method, "PATCH");
      assert.equal(h.writes[1]!.body.expectedVersion, 2);
      assert.deepEqual(h.writes[1]!.body.scopes, ["read"]);
      if (renamed) assert.equal(h.writes[1]!.body.displayName, "My edited name");
      else assert.equal(Object.hasOwn(h.writes[1]!.body, "displayName"), false);
    } finally {
      h.restore();
    }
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

test("conflict recovery reads cannot replace a dismissed editor or a later workflow", async () => {
  for (const path of ["/definitions/editor-provider", "/sites"]) {
    for (const next of ["dismiss", "new-editor"] as const) {
      const h = editorHarness();
      try {
        await h.begin();
        h.control("displayName").value = "Conflicted draft";
        await h.submit();
        const resume = h.pauseRead(path);
        const recovering = h.node("error").children.at(-1)!.onclick!();
        await settle();
        h.modal.close();
        resume();
        if (next === "new-editor") await h.begin();
        await recovering;
        await settle();
        if (next === "dismiss") assert.equal(h.modal.open, false);
        else assert.equal(h.control("displayName").value, "Original");
        assert.equal(h.writes.length, 1, "stale recovery never submits");
      } finally {
        h.restore();
      }
    }
  }
});

test("dismissed provider creates identify the submitted provider after later dialogs close", async () => {
  for (const outcome of ["saved", "failed", "signed-out"] as const) {
    const h = editorHarness();
    try {
      await h.begin(true);
      h.control("id").value = "entered-provider-id";
      h.control("displayName").value = "Entered provider name";
      h.control("apiHosts").value = "https://created.test";
      let complete!: (response: Response) => void;
      h.write = () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        });
      const pending = h.submit();
      assert.equal(h.writes[0]!.method, "POST");
      assert.equal(h.writes[0]!.body.id, "entered-provider-id");
      h.control("id").value = "later-unsaved-id";
      h.modal.close();
      await h.begin();
      if (outcome === "signed-out") h.providers.clear();
      complete(
        outcome === "saved"
          ? Response.json({ definition: h.definition })
          : Response.json(
              { error: { code: "request-failed", message: "Try again later." } },
              { status: 503 },
            ),
      );
      await pending;
      assert.equal(h.modal.open, true, "completion does not close the later editor");
      assert.deepEqual(h.notices, [], "notice waits until the later editor closes");
      h.modal.close();
      if (outcome === "signed-out") assert.deepEqual(h.notices, []);
      else {
        assert.equal(h.notices.length, 1);
        assert.match(h.notices[0]!, /Entered provider name \(entered-provider-id\)/);
        assert.match(
          h.notices[0]!,
          outcome === "saved" ? /saved/ : /did not complete.*Try again later/,
        );
        assert.doesNotMatch(h.notices[0]!, /new provider|later-unsaved-id/);
      }
    } finally {
      h.restore();
    }
  }
});

test("conflict recovery distinguishes reordered audience options from edited membership", async () => {
  for (const audience of [
    ["site-b", "site-a"],
    ["site-b", "site-a", "site-a"],
  ]) {
    for (const changed of [false, true]) {
      const h = editorHarness();
      try {
        h.definition = { ...h.definition, audience };
        await h.begin();
        assert.deepEqual(h.control("audience").selectedOptions, [
          { value: "site-a" },
          { value: "site-b" },
        ]);
        h.control("displayName").value = "Renamed";
        if (changed) h.control("audience").selectedOptions = [{ value: "site-c" }];
        await h.submit();
        if (changed) assert.deepEqual(h.writes[0]!.body.audience, ["site-c"]);
        else
          assert.equal(
            Object.hasOwn(h.writes[0]!.body, "audience"),
            false,
            "option order is not a membership edit",
          );
        h.definition = { ...h.definition, audience: ["site-a"], version: 2 };
        await h.node("error").children.at(-1)!.onclick!();
        await settle();
        assert.deepEqual(h.control("audience").selectedOptions, [
          { value: changed ? "site-c" : "site-a" },
        ]);
        h.write = async () => Response.json({ definition: h.definition });
        await h.submit();
        if (changed) assert.deepEqual(h.writes[1]!.body.audience, ["site-c"]);
        else
          assert.equal(
            Object.hasOwn(h.writes[1]!.body, "audience"),
            false,
            "concurrent membership stays current",
          );
        assert.equal(h.writes[1]!.body.expectedVersion, 2);
      } finally {
        h.restore();
      }
    }
  }
});

test("conflict recovery retains incomplete advanced protocol JSON without rendering it as structured data", async () => {
  for (const protocol of [
    { authentication: null },
    { authentication: { method: "client_credentials", clientAuthentication: null } },
    { authentication: { method: "none" }, credentialPlacement: null },
  ]) {
    const h = editorHarness();
    try {
      await h.begin();
      h.control("displayName").value = "My advanced draft";
      const advanced = JSON.stringify(protocol, null, 4);
      h.editAdvanced(advanced);
      h.control("confirmGeneration").checked = true;
      await h.submit();
      h.definition = { ...h.definition, version: 2 };
      await h.node("error").children.at(-1)!.onclick!();
      await settle();
      assert.equal(h.control("displayName").value, "My advanced draft");
      assert.equal(h.control("advanced").value, advanced, "preserves raw advanced text");
      assert.equal(h.node("commonProtocol").disabled, true);
      assert.equal(h.control("method").disabled, true);
      assert.equal(h.control("confirmGeneration").checked, false);
      assert.equal(h.writes.length, 1);
      h.editAdvanced(
        JSON.stringify({
          authentication: { method: "static" },
          credentialPlacement: { kind: "bearer" },
        }),
      );
      h.control("confirmGeneration").checked = true;
      h.write = async () => Response.json({ definition: h.definition });
      await h.submit();
      assert.equal(h.writes[1]!.body.expectedVersion, 2);
      assert.deepEqual(h.writes[1]!.body.authentication, { method: "static" });
      assert.equal(h.writes[1]!.body.displayName, "My advanced draft");
    } finally {
      h.restore();
    }
  }
});

test("provider create and edit distinguish audience sites across deployments and submit site IDs", async () => {
  const sites = [
    { id: "west-default", deploymentId: "west", contentUrl: "", enabled: true },
    { id: "east-default", deploymentId: "east", contentUrl: "", enabled: true },
    { id: "west-team", deploymentId: "west", contentUrl: "team", enabled: true },
    { id: "east-team", deploymentId: "east", contentUrl: "team", enabled: false },
  ];
  for (const editing of [false, true]) {
    const h = editorHarness(sites);
    try {
      h.definition = {
        ...h.definition,
        id: "audience-provider",
        displayName: "Audience provider",
        audience: ["west-default", "east-team"],
        version: 3,
      };
      await h.begin(!editing);
      if (!editing) {
        h.control("id").value = h.definition.id;
        h.control("displayName").value = h.definition.displayName;
      }
      const audience = h.body.match(/<select name="audience"[^>]*>(.*?)<\/select>/)![1]!;
      const options = [...audience.matchAll(/<option value="([^"]+)" ([^>]*)>(.*?)<\/option>/g)];
      assert.deepEqual(
        options.map((o) => [o[1], o[3]]),
        [
          ["west-default", "west - Default site"],
          ["east-default", "east - Default site"],
          ["west-team", "west - team"],
          ["east-team", "east - team (disabled)"],
        ],
      );
      assert.deepEqual(
        h.control("audience").selectedOptions,
        (editing ? h.definition.audience : []).map((value) => ({ value })),
      );
      h.control("audience").selectedOptions = [{ value: "east-default" }, { value: "west-team" }];
      h.write = async () => Response.json({ definition: h.definition });
      await h.submit();
      assert.equal(h.writes.length, 1);
      assert.equal(h.writes[0]!.method, editing ? "PATCH" : "POST");
      assert.deepEqual(h.writes[0]!.body.audience, ["east-default", "west-team"]);
      if (editing) assert.equal(h.writes[0]!.body.expectedVersion, 3);
    } finally {
      h.restore();
    }
  }
});

test("provider edits preserve header prefixes and explain genuine redefinitions", async () => {
  for (const prefix of [undefined, "", "Token "]) {
    const h = editorHarness();
    try {
      h.definition = {
        ...h.definition,
        id: "header-provider",
        apiHosts: ["https://provider.test"],
        authentication: { method: "static" },
        credentialPlacement: {
          kind: "header",
          name: "X-Api-Key",
          ...(prefix !== undefined ? { prefix } : {}),
        },
        generation: 2,
        version: 3,
        credential: { set: true, setAt: null },
        connectionCounts: {
          connected: prefix === undefined ? 0 : 1,
          needsAuthorization: 0,
          disconnected: 0,
        },
        operations: { "synthetic/read": { enabled: true, contractMajor: 1, options: {} } },
      };
      await h.begin();
      assert.equal(h.control("placement").value, "header");
      assert.equal(h.control("placementName").value, "X-Api-Key");
      assert.equal(h.control("placementPrefix").value, prefix ?? "");
      assert.equal(
        h.node("generationConfirm").hidden,
        true,
        `unchanged prefix ${JSON.stringify(prefix)}`,
      );
      h.editField("displayName", "Renamed");
      assert.equal(h.node("generationConfirm").hidden, true);
      h.editField("placementPrefix", "Different ");
      assert.equal(
        h.node("generationConfirm").hidden,
        false,
        "a genuine prefix change still requires redefinition",
      );
      assert.match(h.node("generationNotice").textContent, /Enabled operations will be disabled/);
      assert.match(
        h.node("generationNotice").textContent,
        /review and re-enable.*Manage operations/i,
      );
      assert.match(
        h.node("generationNotice").textContent,
        new RegExp(`disconnects ${h.definition.connectionCounts.connected} active connection`),
      );
      assert.match(
        h.body,
        /I understand existing connections will be disconnected and enabled operations will be disabled/,
      );
      h.editField("placementPrefix", prefix ?? "");
      assert.equal(h.node("generationConfirm").hidden, true);
      h.write = async () => Response.json({ definition: h.definition });
      await h.submit();
      assert.deepEqual(h.writes, [
        { method: "PATCH", body: { displayName: "Renamed", expectedVersion: 3 } },
      ]);
    } finally {
      h.restore();
    }
  }
});

test("redefinition notices explain conditional shared machine setup for the draft method", async () => {
  for (const complete of [true, false]) {
    const h = editorHarness();
    try {
      h.definition = {
        ...h.definition,
        generation: 3,
        authentication: {
          method: "client_credentials",
          tokenEndpoint: "https://provider.test/token",
          clientAuthentication: { method: "client_secret_basic", clientId: "client" },
          scopeParameter: { name: "scope", separator: " " },
          response: {
            format: "json",
            mapping: { accessToken: ["access_token"] },
            rules: { successStatuses: [200] },
          },
        },
        secrets: { ...h.definition.secrets, clientSecret: { set: complete, setAt: null } },
        setup: complete
          ? { state: "ready", missing: [], actions: ["connect"] }
          : {
              state: "needs-setup",
              missing: ["secrets.clientSecret"],
              actions: ["set-secrets", "connect"],
            },
      };
      await h.begin();
      h.editAdvanced(
        JSON.stringify({
          authentication: h.definition.authentication,
          credentialPlacement: h.definition.credentialPlacement,
        }),
      );
      h.editField("apiHosts", "https://replacement.test");
      const notice = h.node("generationNotice").textContent;
      assert.match(notice, /generation 4 and disconnects 1 active connection/);
      assert.match(notice, /shared machine connection.*authorized automatically/i);
      assert.match(notice, /required application material is complete/);
      assert.match(notice, /Otherwise, complete setup and connect/);
      assert.match(notice, /Token exchange waits until use/);
      assert.doesNotMatch(notice, /Accounts must reconnect/);
      assert.match(notice, /Enabled operations will be disabled/);

      h.editAdvanced(
        JSON.stringify({
          authentication: { method: "static" },
          credentialPlacement: { kind: "bearer" },
        }),
      );
      assert.match(h.node("generationNotice").textContent, /Accounts must reconnect/);
      assert.doesNotMatch(h.node("generationNotice").textContent, /authorized automatically/);

      h.editAdvanced(
        JSON.stringify({
          authentication: h.definition.authentication,
          credentialPlacement: h.definition.credentialPlacement,
        }),
      );
      assert.match(h.node("generationNotice").textContent, /shared machine connection/);
    } finally {
      h.restore();
    }
  }
});
