import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildConsole } from "../scripts/build-console.ts";
import { AdminApi, clearToast, type Dialogs, toast } from "../src/console/dom.ts";
import {
  clientAuthenticationReader,
  defaultAuthentication,
  definitionChanges,
  editableDefinition,
  newDefinition,
  serializeSecret,
} from "../src/console/model.ts";
import { Providers } from "../src/console/providers.ts";
import { Status } from "../src/console/status.ts";
import type { ClientAuthentication, DefinitionView } from "../src/contracts/operator.ts";

test("console secret writes preserve exact multiline input and require explicit clearing", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n";
  assert.deepEqual(serializeSecret({ destination: "signingPrivateKey", multiline: pem }), {
    secrets: { signingPrivateKey: pem },
  });
  const json = '{\n  "private_key": "synthetic"\n}\n';
  assert.deepEqual(
    serializeSecret({ destination: "credential", kind: "import", multiline: json }),
    { credential: { kind: "import", value: json } },
  );
  assert.throws(
    () => serializeSecret({ destination: "clientSecret", value: "" }),
    /Blank never clears/,
  );
  assert.deepEqual(serializeSecret({ destination: "clientSecret", clear: true }), {
    secrets: { clientSecret: null },
  });
  assert.deepEqual(serializeSecret({ destination: "credential", clear: true }), {
    credential: null,
  });
  assert.throws(
    () => serializeSecret({ destination: "clientSecret", clear: true, value: "synthetic" }),
    /either/,
  );
  assert.throws(
    () => serializeSecret({ destination: "clientSecret", value: "one", multiline: "two" }),
    /one value/,
  );
});

test("connection keys and Basic credentials never become application secrets", () => {
  assert.deepEqual(
    serializeSecret({
      destination: "credential",
      kind: "jwt",
      multiline: "key\n",
      issuer: "synthetic-issuer",
    }),
    { credential: { kind: "jwt", privateKey: "key\n", issuer: "synthetic-issuer" } },
  );
  assert.deepEqual(
    serializeSecret({
      destination: "credential",
      kind: "basic",
      username: "user",
      password: " pass ",
    }),
    { credential: { kind: "basic", username: "user", password: " pass " } },
  );
});

test("public drafts copy catalog data and exclude all read metadata and credentials", () => {
  const template = newDefinition();
  template.apiHosts = ["https://example.test"];
  const draft = newDefinition(template);
  draft.apiHosts.push("https://other.test");
  assert.equal(template.apiHosts.length, 1);
  const view: DefinitionView = {
    ...template,
    retired: false,
    generation: 1,
    version: 3,
    secrets: {
      clientSecret: { set: true, setAt: null },
      signingPrivateKey: { set: false, setAt: null },
      signingSecret: { set: false, setAt: null },
    },
    credential: { set: true, setAt: null },
    setup: { state: "ready", missing: [], actions: [] },
    connectionCounts: { connected: 1, needsAuthorization: 0, disconnected: 0 },
  };
  assert.deepEqual(editableDefinition(view), template);
  assert.equal(Object.hasOwn(editableDefinition(view), "secrets"), false);
});

test("ordinary edits retain generation while every destination or interpretation edit redefines", () => {
  const before = newDefinition();
  before.id = "test";
  before.reauthorizationInterval = 60;
  const after = structuredClone(before);
  after.displayName = "Changed";
  delete after.reauthorizationInterval;
  assert.deepEqual(definitionChanges(before, after), {
    redefine: false,
    patch: { displayName: "Changed", reauthorizationInterval: null },
  });
  for (const change of [
    { apiHosts: ["https://example.test"] },
    { privateHosts: true },
    { ownership: "personal" as const },
    { authentication: defaultAuthentication("static") },
    { credentialPlacement: { kind: "query" as const, name: "key" } },
  ]) {
    assert.equal(definitionChanges(before, { ...before, ...change }).redefine, true);
  }
});

test("provider edits preserve header prefixes and explain genuine redefinitions", async () => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    for (const prefix of [undefined, "", "Token "]) {
      const definition: DefinitionView = {
        ...newDefinition({
          id: "header-provider",
          displayName: "Original",
          apiHosts: ["https://provider.test"],
          authentication: { method: "static" },
          credentialPlacement: {
            kind: "header",
            name: "X-Api-Key",
            ...(prefix !== undefined ? { prefix } : {}),
          },
        }),
        generation: 2,
        version: 3,
        retired: false,
        secrets: {
          clientSecret: { set: false, setAt: null },
          signingPrivateKey: { set: false, setAt: null },
          signingSecret: { set: false, setAt: null },
        },
        credential: { set: true, setAt: null },
        setup: { state: "ready", missing: [], actions: [] },
        connectionCounts: {
          connected: prefix === undefined ? 0 : 1,
          needsAuthorization: 0,
          disconnected: 0,
        },
        operations: { "synthetic/read": { enabled: true, contractMajor: 1, options: {} } },
      };
      // Only DOM mechanics are stubbed; mount, detail, editor, classification and submission are real.
      class ConsoleNode {
        value = "";
        checked = false;
        hidden = false;
        textContent = "";
        selectedOptions: { value: string }[] = [];
        onclick: ((event?: unknown) => void) | null = null;
        addEventListener(): void {}
        closest(): this {
          return this;
        }
      }
      const nodes = new Map<string, ConsoleNode>();
      const node = (id: string): ConsoleNode => {
        if (!nodes.has(id)) nodes.set(id, new ConsoleNode());
        return nodes.get(id)!;
      };
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { getElementById: node },
      });
      const controls = new Map<string, ConsoleNode>();
      const control = (name: string): ConsoleNode => {
        if (!controls.has(name)) controls.set(name, new ConsoleNode());
        return controls.get(name)!;
      };
      for (const [name, value] of Object.entries({
        id: definition.id,
        displayName: definition.displayName,
        ownership: "shared",
        apiHosts: "https://provider.test",
        placement: "header",
        placementName: "X-Api-Key",
        placementPrefix: prefix ?? "",
      }))
        control(name).value = value;
      control("enabled").checked = true;
      const submit = { disabled: false, isConnected: true };
      const form = {
        elements: { namedItem: control },
        querySelector: () => submit,
        oninput: undefined,
        onsubmit: undefined,
      } as unknown as HTMLFormElement;
      let editorBody = "";
      const dialogs = {
        modal: { open: true, addEventListener() {}, close() {} },
        peek: { open: true, addEventListener() {} },
        showPeek() {},
        open: (_title: string, body: string) => {
          editorBody = body;
          return form;
        },
      } as unknown as Dialogs;
      const writes: { method: string; body: unknown }[] = [];
      globalThis.fetch = (async (url, init) => {
        const path = String(url);
        if (init?.method !== "GET") {
          writes.push({ method: init!.method!, body: JSON.parse(String(init!.body)) });
          return Response.json({ definition });
        }
        return Response.json(
          path.endsWith("/sites")
            ? { sites: [] }
            : path.endsWith("/definitions")
              ? { definitions: [definition] }
              : { definition },
        );
      }) as typeof fetch;
      const providers = new Providers(
        new AdminApi(),
        dialogs,
        () => {},
        () => {},
      );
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
      assert.equal(
        node("generationConfirm").hidden,
        true,
        `unchanged prefix ${JSON.stringify(prefix)}`,
      );
      control("displayName").value = "Renamed";
      form.oninput!({ target: control("displayName") } as unknown as InputEvent);
      assert.equal(node("generationConfirm").hidden, true);
      control("placementPrefix").value = "Different ";
      form.oninput!({ target: control("placementPrefix") } as unknown as InputEvent);
      assert.equal(
        node("generationConfirm").hidden,
        false,
        "a genuine prefix change still requires redefinition",
      );
      assert.match(node("generationNotice").textContent, /Enabled operations will be disabled/);
      assert.match(
        node("generationNotice").textContent,
        /review and re-enable.*Manage operations/i,
      );
      assert.match(
        editorBody,
        /I understand existing connections will be disconnected and enabled operations will be disabled/,
      );
      control("placementPrefix").value = prefix ?? "";
      form.oninput!({ target: control("placementPrefix") } as unknown as InputEvent);
      assert.equal(node("generationConfirm").hidden, true);
      await form.onsubmit!({ preventDefault() {} } as SubmitEvent);
      assert.deepEqual(writes, [
        { method: "PATCH", body: { displayName: "Renamed", expectedVersion: 3 } },
      ]);
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("provider create and edit distinguish audience sites across deployments and submit site IDs", async () => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const sites = [
    { id: "west-default", deploymentId: "west", contentUrl: "", enabled: true },
    { id: "east-default", deploymentId: "east", contentUrl: "", enabled: true },
    { id: "west-team", deploymentId: "west", contentUrl: "team", enabled: true },
    { id: "east-team", deploymentId: "east", contentUrl: "team", enabled: false },
  ];
  const definition: DefinitionView = {
    ...newDefinition({
      id: "audience-provider",
      displayName: "Audience provider",
      audience: ["west-default", "east-team"],
    }),
    generation: 1,
    version: 3,
    retired: false,
    secrets: {
      clientSecret: { set: false, setAt: null },
      signingPrivateKey: { set: false, setAt: null },
      signingSecret: { set: false, setAt: null },
    },
    credential: { set: false, setAt: null },
    setup: { state: "ready", missing: [], actions: [] },
    connectionCounts: { connected: 0, needsAuthorization: 0, disconnected: 0 },
  };
  class ConsoleNode {
    value = "";
    checked = false;
    hidden = false;
    textContent = "";
    innerHTML = "";
    selectedOptions: { value: string }[] = [];
    onclick: ((event?: unknown) => void) | null = null;
    children: ConsoleNode[] = [];
    addEventListener(): void {}
    focus(): void {}
    prepend(child: ConsoleNode): void {
      this.children.unshift(child);
    }
    closest(): this {
      return this;
    }
  }
  const nodes = new Map<string, ConsoleNode>();
  const node = (id: string): ConsoleNode => {
    if (!nodes.has(id)) nodes.set(id, new ConsoleNode());
    return nodes.get(id)!;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: node, createElement: () => new ConsoleNode() },
  });
  try {
    for (const editing of [false, true]) {
      const controls = new Map<string, ConsoleNode>();
      const control = (name: string): ConsoleNode => {
        if (!controls.has(name)) controls.set(name, new ConsoleNode());
        return controls.get(name)!;
      };
      for (const [name, value] of Object.entries({
        id: definition.id,
        displayName: definition.displayName,
        ownership: "shared",
        placement: "bearer",
      }))
        control(name).value = value;
      control("enabled").checked = true;
      const form = {
        elements: { namedItem: control },
        querySelector: () => ({ disabled: false, isConnected: true }),
        querySelectorAll: () => [],
        onsubmit: undefined,
      } as unknown as HTMLFormElement;
      let editorBody = "";
      const dialogs = {
        modal: { open: true, addEventListener() {}, close() {} },
        peek: { open: true, addEventListener() {} },
        showPeek() {},
        open: (_title: string, body: string) => {
          editorBody = body;
          return form;
        },
      } as unknown as Dialogs;
      const writes: { method: string; body: Record<string, unknown> }[] = [];
      globalThis.fetch = (async (url, init) => {
        const path = String(url);
        if (init?.method !== "GET") {
          writes.push({ method: init!.method!, body: JSON.parse(String(init!.body)) });
          return Response.json({ definition });
        }
        return Response.json(
          path.endsWith("/sites")
            ? { sites }
            : path.endsWith("/catalog")
              ? { templates: [] }
              : path.endsWith("/definitions")
                ? { definitions: [definition] }
                : { definition },
        );
      }) as typeof fetch;
      const providers = new Providers(
        new AdminApi(),
        dialogs,
        () => {},
        () => {},
      );
      providers.mount();
      await providers.load();
      if (editing) {
        node("providerContent").onclick!({
          target: {
            closest: () => ({ dataset: { peek: definition.id }, hasAttribute: () => false }),
          },
        });
        await settle();
        node("editProvider").onclick!();
      } else {
        node("add").onclick!();
        await settle();
        node("modalFoot").children[0]!.onclick!();
      }
      await settle();
      const audience = editorBody.match(/<select name="audience"[^>]*>(.*?)<\/select>/)![1]!;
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
        options.filter((o) => o[2]!.includes("selected")).map((o) => o[1]),
        editing ? definition.audience : [],
      );
      control("audience").selectedOptions = [{ value: "east-default" }, { value: "west-team" }];
      await form.onsubmit!({ preventDefault() {} } as SubmitEvent);
      assert.equal(writes.length, 1);
      assert.equal(writes[0]!.method, editing ? "PATCH" : "POST");
      assert.deepEqual(writes[0]!.body.audience, ["east-default", "west-team"]);
      if (editing) assert.equal(writes[0]!.body.expectedVersion, 3);
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("operator transport sends same-origin cookies and CSRF, never retries a mutation", async () => {
  const saved = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_url, init) => {
    calls.push(init!);
    return Response.json(
      {
        error: {
          code: "definition-conflict",
          message: "Definition changed",
          fields: [{ path: "expectedVersion", rule: "current-version" }],
        },
      },
      { status: 409 },
    );
  }) as typeof fetch;
  try {
    const api = new AdminApi();
    api.csrf = "synthetic-csrf";
    await assert.rejects(
      api.request("PUT", "/v1/admin/definitions/test/secrets", {
        expectedVersion: 1,
        secrets: { clientSecret: "synthetic" },
      }),
      { code: "definition-conflict" },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.credentials, "same-origin");
    assert.equal(new Headers(calls[0]!.headers).get("X-TDAS-CSRF"), "synthetic-csrf");
    assert.equal(new Headers(calls[0]!.headers).has("Tableau-Service-Authorization"), false);
  } finally {
    globalThis.fetch = saved;
  }
});

test("denied operator access clears transport state and rejects an older in-flight read", async () => {
  const saved = globalThis.fetch;
  let release!: (response: Response) => void;
  globalThis.fetch = ((path: string) =>
    path.endsWith("definitions")
      ? new Promise<Response>((resolve) => {
          release = resolve;
        })
      : Promise.resolve(
          Response.json(
            { error: { code: "operator-required", message: "Operator access required" } },
            { status: 403 },
          ),
        )) as typeof fetch;
  try {
    const api = new AdminApi();
    api.csrf = "synthetic";
    let denied = 0;
    api.onDenied = () => {
      denied++;
      api.clear();
    };
    const pending = api.request("GET", "/v1/admin/definitions");
    await assert.rejects(api.request("GET", "/v1/admin/session"), { code: "operator-required" });
    release(Response.json({ definitions: [{ id: "must-not-render" }] }));
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(denied, 1);
    assert.equal(api.csrf, "");
  } finally {
    globalThis.fetch = saved;
  }
});

for (const method of ["authorization_code", "client_credentials", "jwt_bearer"] as const) {
  test(`${method} client JWT defaults follow common inputs entered after selecting JWT`, () => {
    const auth = defaultAuthentication(method);
    assert.ok("clientAuthentication" in auth);
    const read = clientAuthenticationReader(auth);
    let client = read(auth.clientAuthentication, {
      method: "private_key_jwt",
      clientId: "",
      tokenEndpoint: "",
    });
    assert.equal(client.method, "private_key_jwt");
    client = read(client, {
      method: "private_key_jwt",
      clientId: "first-client",
      tokenEndpoint: "https://first.test/token",
    });
    assert.ok(client.method === "private_key_jwt");
    assert.equal(client.jwt.issuer, "first-client");
    assert.equal(client.jwt.subject, "first-client");
    assert.equal(client.jwt.audience, "https://first.test/token");
    client = read(client, {
      method: "private_key_jwt",
      clientId: "second-client",
      tokenEndpoint: "https://second.test/token",
    });
    assert.ok(client.method === "private_key_jwt");
    assert.equal(client.jwt.issuer, "second-client");
    assert.equal(client.jwt.subject, "second-client");
    assert.equal(client.jwt.audience, "https://second.test/token");
    client = read(client, {
      method: "client_secret_post",
      clientId: "third-client",
      tokenEndpoint: "https://third.test/token",
    });
    assert.deepEqual(client, { method: "client_secret_post", clientId: "third-client" });
    client = read(client, {
      method: "private_key_jwt",
      clientId: "third-client",
      tokenEndpoint: "https://third.test/token",
    });
    assert.ok(client.method === "private_key_jwt");
    assert.equal(client.jwt.issuer, "third-client");
    assert.equal(client.jwt.subject, "third-client");
    assert.equal(client.jwt.audience, "https://third.test/token");
    assert.deepEqual(read(client, { method: "none", clientId: "", tokenEndpoint: "" }), {
      method: "none",
    });
  });

  test(`${method} loaded JWT defaults follow edits while customized claims retain ownership`, () => {
    const auth = defaultAuthentication(method);
    assert.ok("clientAuthentication" in auth && "tokenEndpoint" in auth);
    auth.tokenEndpoint = "https://original.test/token";
    auth.clientAuthentication = {
      method: "private_key_jwt",
      clientId: "original-client",
      jwt: {
        algorithm: "ES256",
        issuer: "original-client",
        subject: "original-client",
        audience: auth.tokenEndpoint,
        keyId: "loaded-key",
        ttlSeconds: 600,
      },
    };
    const original = structuredClone(auth);
    const readDefaults = clientAuthenticationReader(auth);
    const generated = readDefaults(auth.clientAuthentication, {
      method: "private_key_jwt",
      clientId: "edited-client",
      tokenEndpoint: "https://edited.test/token",
    });
    assert.ok(generated.method === "private_key_jwt");
    assert.deepEqual(generated.jwt, {
      ...auth.clientAuthentication.jwt,
      issuer: "edited-client",
      subject: "edited-client",
      audience: "https://edited.test/token",
    });
    assert.deepEqual(auth, original);
    auth.clientAuthentication.jwt.issuer = "custom-issuer";
    auth.clientAuthentication.jwt.subject = "custom-subject";
    auth.clientAuthentication.jwt.audience = "https://custom.test/token";
    const custom = structuredClone(auth);
    const customClaims = structuredClone(auth.clientAuthentication.jwt);
    const readCustom = clientAuthenticationReader(auth);
    let client: ClientAuthentication = auth.clientAuthentication;
    for (const [clientId, tokenEndpoint] of [
      ["custom-issuer", "https://custom.test/token"],
      ["custom-subject", "https://last.test/token"],
      ["last-client", "https://final.test/token"],
    ] as const) {
      client = readCustom(client, { method: "private_key_jwt", clientId, tokenEndpoint });
      assert.ok(client.method === "private_key_jwt");
      assert.deepEqual(client.jwt, customClaims);
    }
    assert.deepEqual(auth, custom);
    delete auth.clientAuthentication.jwt.subject;
    const readOmitted = clientAuthenticationReader(auth);
    const omitted = readOmitted(auth.clientAuthentication, {
      method: "private_key_jwt",
      clientId: "last-client",
      tokenEndpoint: "https://final.test/token",
    });
    assert.ok(omitted.method === "private_key_jwt");
    assert.equal(Object.hasOwn(omitted.jwt, "subject"), false);
    assert.equal(omitted.jwt.audience, "https://custom.test/token");
  });
}

test("console build emits the expected files and HTML asset links without inline markup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tdas-console-"));
  try {
    const result = await buildConsole(directory);
    assert.deepEqual(result.files, ["index.html", "index.js", "index.css"]);
    const html = await readFile(join(directory, "index.html"), "utf8");
    assert.match(html, /src="\/console\/assets\/index.js"/);
    assert.match(html, /href="\/console\/assets\/index.css"/);
    assert.doesNotMatch(html, /<style|\son\w+=|<script(?![^>]*src=)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("audit pagination keeps applied filters until explicit reset and ignores cleared responses", async () => {
  const nodes = new Map<string, AuditNode>();
  class AuditNode {
    value = "";
    disabled = false;
    onclick: ((event: { target: AuditNode }) => void) | null = null;
    onkeydown: ((event: { key: string }) => void) | null = null;
    #html = "";
    readonly #attributes: string;
    constructor(attributes = "") {
      this.#attributes = attributes;
    }
    get innerHTML(): string {
      return this.#html;
    }
    set innerHTML(html: string) {
      this.#html = html;
      for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g))
        nodes.set(match[1]!, new AuditNode(match[0]));
    }
    closest(): AuditNode {
      return this;
    }
    hasAttribute(name: string): boolean {
      return this.#attributes.includes(name);
    }
    replaceChildren(): void {
      this.#html = "";
      nodes.clear();
      nodes.set("status", this);
    }
  }
  const node = (id: string): AuditNode => {
    const result = nodes.get(id);
    assert.ok(result, `mounted control ${id}`);
    return result;
  };
  nodes.set("status", new AuditNode());
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: (id: string) => nodes.get(id) ?? null },
  });
  const requests: URLSearchParams[] = [];
  const responses: ((response: Response) => void)[] = [];
  globalThis.fetch = (async (url) => {
    const parsed = new URL(String(url), "https://service.test");
    if (parsed.pathname !== "/v1/admin/audit") return Response.json({}, { status: 503 });
    requests.push(parsed.searchParams);
    return new Promise<Response>((resolve) => responses.push(resolve));
  }) as typeof fetch;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const page = (prefix: string, count: number) => ({
    entries: Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      at: "2026-11-17T07:40:00Z",
      action: prefix,
      actor: "operator",
      subject: "definition",
      details: {},
    })),
  });
  const answer = async (prefix: string, count = 100) => {
    const resolve = responses.shift();
    assert.ok(resolve, "an audit request is pending");
    resolve(Response.json(page(prefix, count)));
    await settle();
  };
  const click = (attribute: string) =>
    node("status").onclick!({ target: new AuditNode(attribute) });
  try {
    const status = new Status(new AdminApi());
    status.mount();
    node("range").value = "1";
    node("auditAction").value = "first";
    node("auditDefinition").value = "provider-one";
    const initial = status.load();
    await answer("first");
    await initial;
    node("auditAction").value = "draft";
    node("auditDefinition").value = "provider-two";
    click("data-more-audit");
    assert.equal(requests.at(-1)!.get("action"), "first");
    assert.equal(requests.at(-1)!.get("definition"), "provider-one");
    assert.equal(requests.at(-1)!.get("before"), "first-99");
    await answer("older", 1);
    assert.ok(node("auditContent").innerHTML.includes("<td>first</td>"));
    assert.ok(node("auditContent").innerHTML.includes("older"));
    node("filterAudit").onclick!({ target: node("filterAudit") });
    assert.equal(requests.at(-1)!.get("action"), "draft");
    assert.equal(requests.at(-1)!.get("definition"), "provider-two");
    assert.equal(requests.at(-1)!.has("before"), false);
    assert.equal(node("auditContent").innerHTML.includes("older"), false);
    await answer("applied");
    node("auditAction").value = "enter";
    node("auditAction").onkeydown!({ key: "Enter" });
    assert.equal(requests.at(-1)!.get("action"), "enter");
    assert.equal(requests.at(-1)!.has("before"), false);
    const fail = responses.shift();
    assert.ok(fail);
    fail(Response.json({}, { status: 503 }));
    await settle();
    assert.ok(node("auditContent").innerHTML.includes("Retry audit"));
    node("auditAction").value = "retry";
    click("data-retry-audit");
    assert.equal(requests.at(-1)!.get("action"), "retry");
    assert.equal(requests.at(-1)!.has("before"), false);
    await answer("retried");
    node("auditAction").value = "refreshed";
    const refreshed = status.load();
    assert.equal(requests.at(-1)!.get("action"), "refreshed");
    assert.equal(requests.at(-1)!.has("before"), false);
    await answer("refreshed");
    await refreshed;
    click("data-more-audit");
    const stale = responses.shift();
    assert.ok(stale);
    status.clear();
    status.mount();
    node("range").value = "1";
    const restored = status.load();
    assert.equal(requests.at(-1)!.has("action"), false);
    assert.equal(requests.at(-1)!.has("definition"), false);
    assert.equal(requests.at(-1)!.has("before"), false);
    await answer("restored", 1);
    await restored;
    stale(Response.json(page("stale", 1)));
    await settle();
    assert.ok(node("auditContent").innerHTML.includes("restored"));
    assert.equal(node("auditContent").innerHTML.includes("stale"), false);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("toast retains active outcomes and resets its expiry and session state", (t) => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const node = { textContent: "", hidden: true };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: () => node },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    toast("Alpha failed.");
    t.mock.timers.tick(5999);
    toast("Beta retired.");
    t.mock.timers.tick(1);
    assert.equal(node.hidden, false);
    assert.match(node.textContent, /Alpha failed/);
    assert.match(node.textContent, /Beta retired/);
    clearToast();
    assert.equal(node.hidden, true);
    assert.equal(node.textContent, "");
    toast("Fresh session.");
    t.mock.timers.tick(5999);
    assert.equal(node.hidden, false, "reset cancels the previous session's expiry");
    assert.equal(node.textContent, "Fresh session.");
    t.mock.timers.tick(1);
    assert.equal(node.hidden, true);
    assert.equal(node.textContent, "");
  } finally {
    clearToast();
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("retirement reports dismissed outcomes, refreshes state and respects session changes", async () => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  class ConsoleNode {
    value = "";
    innerHTML = "";
    textContent = "";
    hidden = false;
    disabled = false;
    checked = true;
    onclick: ((event?: unknown) => void) | null = null;
    replaceChildren(): void {
      this.innerHTML = "";
    }
    focus(): void {}
    addEventListener(): void {}
  }
  const nodes = new Map<string, ConsoleNode>();
  const node = (id: string): ConsoleNode => {
    if (!nodes.has(id)) nodes.set(id, new ConsoleNode());
    return nodes.get(id)!;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: node },
  });
  const listeners: (() => void)[] = [];
  const closeEvents: (() => void)[] = [];
  let deferClose = false;
  const modal = {
    open: false,
    addEventListener: (_event: string, listener: () => void) => listeners.push(listener),
    close() {
      if (!this.open) return;
      this.open = false;
      const dispatch = () => {
        for (const listener of listeners) listener();
      };
      if (deferClose) closeEvents.push(dispatch);
      else dispatch();
    },
  };
  const peekListeners: (() => void)[] = [];
  const peek = {
    open: false,
    addEventListener: (_event: string, listener: () => void) => peekListeners.push(listener),
    close() {
      this.open = false;
      for (const listener of peekListeners) listener();
    },
  };
  const form = {
    elements: { namedItem: () => node("confirm") },
    querySelector: (selector: string) => node(selector === '[type="submit"]' ? "submit" : "error"),
    querySelectorAll: () => [],
    onsubmit: null,
  } as unknown as HTMLFormElement;
  const dialogs = {
    modal,
    peek,
    showPeek() {
      peek.open = true;
    },
    open: () => {
      peek.close();
      modal.open = true;
      return form;
    },
  } as unknown as Dialogs;
  let retired = false;
  let providerId = "retire-me";
  let pauseList = false;
  let completeList: ((response: Response) => void) | undefined;
  let complete: (response: Response) => void = () => assert.fail("no pending retirement");
  let listReads = 0;
  const definition = (): DefinitionView => ({
    ...newDefinition({
      id: providerId,
      displayName: providerId === "retire-me" ? "Retire me" : providerId,
    }),
    retired,
    generation: 1,
    version: 1,
    secrets: {
      clientSecret: { set: false, setAt: null },
      signingPrivateKey: { set: false, setAt: null },
      signingSecret: { set: false, setAt: null },
    },
    credential: { set: true, setAt: null },
    setup: { state: retired ? "retired" : "ready", missing: [], actions: [] },
    connectionCounts: { connected: retired ? 0 : 1, needsAuthorization: 0, disconnected: 0 },
  });
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path.endsWith("/retire"))
      return new Promise<Response>((resolve) => {
        complete = resolve;
      });
    if (path.endsWith("/definitions")) {
      listReads++;
      if (pauseList)
        return new Promise<Response>((resolve) => {
          completeList = resolve;
        });
      return Response.json({ definitions: [definition()] });
    }
    return Response.json({ definition: definition() });
  }) as typeof fetch;
  const notices: string[] = [];
  const api = new AdminApi();
  const providers = new Providers(
    api,
    dialogs,
    (message) => {
      notices.push(message);
      toast(message);
    },
    () => {},
  );
  const begin = async (id = "retire-me") => {
    providerId = id;
    retired = false;
    providers.mount();
    await providers.load();
    node("providerContent").onclick!({
      target: {
        closest: () => ({ dataset: { peek: id }, hasAttribute: () => false }),
      },
    });
    await settle();
    node("retireProvider").onclick!();
    const pending = form.onsubmit!({ preventDefault() {} } as SubmitEvent);
    assert.equal(node("submit").disabled, true);
    return { pending };
  };
  try {
    let { pending } = await begin();
    modal.close();
    retired = true;
    complete(Response.json({ connectionsEnded: 1 }));
    await pending;
    assert.match(node("providerContent").innerHTML, /Retired/);
    assert.match(notices.at(-1)!, /retired/);

    ({ pending } = await begin());
    modal.close();
    modal.open = true; // Another workflow may be opened before the response arrives.
    node("modalBody").innerHTML = "Another provider confirmation";
    const beforeFailure = notices.length;
    complete(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await pending;
    assert.equal(modal.open, true);
    assert.equal(node("modalBody").innerHTML, "Another provider confirmation");
    assert.equal(notices.length, beforeFailure, "the notice timer waits for the newer dialog");
    modal.close();
    assert.match(notices.at(-1)!, /Retire me.*retire-me.*Try again later/);

    ({ pending } = await begin());
    modal.close();
    modal.open = true;
    const beforeSuccess = notices.length;
    retired = true;
    complete(Response.json({ connectionsEnded: 1 }));
    await pending;
    assert.match(node("providerContent").innerHTML, /Retired/);
    assert.equal(modal.open, true);
    assert.equal(notices.length, beforeSuccess);
    modal.close();
    assert.match(notices.at(-1)!, /Retire me.*retire-me.*retired/);

    ({ pending } = await begin());
    modal.close();
    peek.open = true;
    const beforePeek = notices.length;
    complete(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await pending;
    assert.equal(notices.length, beforePeek);
    peek.close();
    assert.match(notices.at(-1)!, /Retire me.*retire-me.*Try again later/);

    ({ pending } = await begin());
    deferClose = true;
    modal.close();
    const noticeCount = notices.length;
    complete(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await pending;
    for (const dispatch of closeEvents.splice(0)) dispatch();
    deferClose = false;
    assert.equal(notices.length, noticeCount + 1);
    assert.match(notices.at(-1)!, /Try again later/);

    ({ pending } = await begin());
    complete(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await pending;
    assert.equal(node("submit").disabled, false);
    assert.match(node("error").textContent, /Try again later/);
    pending = form.onsubmit!({ preventDefault() {} } as SubmitEvent);
    retired = true;
    complete(Response.json({ connectionsEnded: 1 }));
    await pending;
    assert.match(node("providerContent").innerHTML, /Retired/);

    ({ pending } = await begin());
    const beforeConflict = notices.length;
    complete(
      Response.json(
        { error: { code: "definition-conflict", message: "Review the current version." } },
        { status: 409 },
      ),
    );
    await pending;
    assert.equal(modal.open, true);
    assert.equal(node("submit").disabled, true);
    assert.match(node("error").textContent, /Review the current version/);
    assert.equal(notices.length, beforeConflict);
    modal.close();

    ({ pending } = await begin());
    modal.close();
    modal.open = true;
    const beforeClear = notices.length;
    complete(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await pending;
    providers.clear();
    modal.close();
    assert.equal(notices.length, beforeClear, "sign-out discards a deferred outcome");

    clearToast();
    const alpha = await begin("alpha");
    const completeAlpha = complete;
    modal.close();
    const beta = await begin("beta");
    const completeBeta = complete;
    completeAlpha(
      Response.json({ error: { code: "temporary", message: "Try again later." } }, { status: 503 }),
    );
    await alpha.pending;
    assert.equal(node("toast").hidden, true, "alpha waits while beta is open");
    deferClose = true;
    pauseList = true;
    retired = true;
    completeBeta(Response.json({ connectionsEnded: 1 }));
    await settle();
    assert.ok(completeList, "beta's post-retirement refresh is pending");
    assert.equal(modal.open, false);
    for (const dispatch of closeEvents.splice(0)) dispatch();
    assert.match(node("toast").textContent, /alpha.*Try again later/);
    completeList(Response.json({ definitions: [definition()] }));
    await beta.pending;
    assert.match(node("toast").textContent, /alpha.*Try again later/);
    assert.match(node("toast").textContent, /beta.*retired/);
    assert.equal(node("toast").hidden, false);
    pauseList = false;
    deferClose = false;
    providers.clear();
    clearToast();
    assert.equal(node("toast").hidden, true);
    assert.equal(node("toast").textContent, "");
    toast("Fresh session notification.");
    assert.equal(node("toast").textContent, "Fresh session notification.");
    clearToast();

    ({ pending } = await begin());
    const before = { reads: listReads, notices: notices.length };
    api.clear();
    providers.clear();
    modal.close();
    complete(Response.json({ connectionsEnded: 1 }));
    await pending;
    assert.equal(listReads, before.reads);
    assert.equal(notices.length, before.notices);
    assert.equal(node("providers").innerHTML, "");
  } finally {
    clearToast();
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
