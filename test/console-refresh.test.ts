import assert from "node:assert/strict";
import { test } from "node:test";
import { AdminApi, type Dialogs } from "../src/console/dom.ts";
import { newDefinition } from "../src/console/model.ts";
import { Providers } from "../src/console/providers.ts";
import { Status } from "../src/console/status.ts";
import type { DefinitionView, MetricsView } from "../src/contracts/operator.ts";

test("failed provider refresh preserves metric and audit scopes through pending reads and recovery", async () => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedFetch = globalThis.fetch;
  class ConsoleNode {
    value = "";
    hidden = false;
    onclick: (() => void) | null = null;
    onchange: (() => void) | null = null;
    #html = "";
    readonly id: string;
    constructor(id: string) {
      this.id = id;
    }
    get innerHTML(): string {
      return this.#html;
    }
    set innerHTML(html: string) {
      this.#html = html;
      // Replacing select options resets the selection as it does in a browser.
      if (this.id.endsWith("Definition")) this.value = "";
    }
    querySelectorAll(): [] {
      return [];
    }
  }
  const nodes = new Map<string, ConsoleNode>();
  const node = (id: string): ConsoleNode => {
    if (!nodes.has(id)) nodes.set(id, new ConsoleNode(id));
    return nodes.get(id)!;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { getElementById: node },
  });
  const definitions: DefinitionView[] = ["one", "two"].map((id) => ({
    ...newDefinition({ id, displayName: `Provider ${id}` }),
    retired: false,
    generation: 1,
    version: 1,
    secrets: {
      clientSecret: { set: false, setAt: null },
      signingPrivateKey: { set: false, setAt: null },
      signingSecret: { set: false, setAt: null },
    },
    credential: { set: false, setAt: null },
    setup: { state: "ready", missing: [], actions: [] },
    connectionCounts: { connected: 0, needsAuthorization: 0, disconnected: 0 },
  }));
  let failProviders = false;
  let pause = false;
  const pending: (() => void)[] = [];
  const queries: URL[] = [];
  globalThis.fetch = (async (url) => {
    const parsed = new URL(String(url), "https://console.test");
    if (parsed.pathname === "/v1/admin/definitions")
      return failProviders
        ? Response.json(
            { error: { code: "temporary", message: "Database unavailable" } },
            { status: 503 },
          )
        : Response.json({ definitions });
    if (parsed.pathname === "/v1/admin/status") return Response.json({}, { status: 503 });
    queries.push(parsed);
    if (pause) await new Promise<void>((resolve) => pending.push(resolve));
    const selected = parsed.searchParams.get("definition");
    if (parsed.pathname === "/v1/admin/audit")
      return Response.json({
        entries: (selected ? [selected] : ["one", "two"]).map((subject) => ({
          id: subject,
          at: new Date().toISOString(),
          action: "definition.update",
          actor: "Operator",
          subject,
          detail: {},
        })),
      });
    const metrics: MetricsView = {
      from: parsed.searchParams.get("from")!,
      to: parsed.searchParams.get("to")!,
      observedAt: new Date().toISOString(),
      flushedThrough: null,
      mayBeIncomplete: false,
      totals: {
        requests: selected ? 7 : 17,
        errors: 0,
        upstreamSamples: 0,
        upstreamHistogram: { upperBoundsMs: [null], counts: [0] },
        upstreamP50Ms: null,
        upstreamP95Ms: null,
        refreshFailures: 0,
        exchangeFailures: 0,
      },
      series: [],
    };
    return Response.json(metrics);
  }) as typeof fetch;
  let loading: Promise<void> | undefined;
  try {
    const api = new AdminApi();
    const status = new Status(api);
    const providers = new Providers(
      api,
      { modal: { addEventListener() {} }, peek: { addEventListener() {} } } as unknown as Dialogs,
      () => {},
      (items) => status.definitions(items),
    );
    status.mount();
    providers.mount();
    node("range").value = "1";
    await providers.load();
    node("metricDefinition").value = "one";
    node("auditDefinition").value = "one";
    await status.load();
    assert.match(node("metricContent").innerHTML, /<strong>7<\/strong>/);
    assert.match(node("auditContent").innerHTML, /<td>one<\/td>/);
    assert.doesNotMatch(node("auditContent").innerHTML, /<td>two<\/td>/);

    pause = true;
    loading = status.load();
    assert.equal(pending.length, 2);
    failProviders = true;
    await providers.load();
    assert.match(node("providerContent").innerHTML, /Providers could not be loaded/);
    assert.equal(node("metricDefinition").value, "one");
    assert.equal(node("auditDefinition").value, "one");
    for (const release of pending) release();
    await loading;
    assert.match(node("metricContent").innerHTML, /<strong>7<\/strong>/);
    assert.match(node("auditContent").innerHTML, /<td>one<\/td>/);
    assert.doesNotMatch(node("auditContent").innerHTML, /<td>two<\/td>/);

    pause = false;
    failProviders = false;
    await providers.load();
    assert.equal(node("metricDefinition").value, "one");
    assert.equal(node("auditDefinition").value, "one");
    await status.load();
    assert.equal(queries.at(-2)!.searchParams.get("definition"), "one");
    assert.equal(queries.at(-1)!.searchParams.get("definition"), "one");
    node("metricDefinition").value = "";
    node("auditDefinition").value = "";
    await status.load();
    assert.match(node("metricContent").innerHTML, /<strong>17<\/strong>/);
    assert.match(node("auditContent").innerHTML, /<td>one<\/td>/);
    assert.match(node("auditContent").innerHTML, /<td>two<\/td>/);
  } finally {
    for (const release of pending) release();
    await loading;
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
