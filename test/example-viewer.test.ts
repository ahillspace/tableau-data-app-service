import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

class Element {
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  returnValue = "";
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

async function mount(app: "github" | "slack", entry: "request" | "pager" | "events") {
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
  const calls: string[] = [];
  const bundled = await build({
    entryPoints: [`examples/${app}/app.ts`],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
  });
  const fetch = async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.endsWith("/restore"))
      return Response.json({
        bearer: "b",
        session: {
          userName: restores++ ? "Viewer B" : "Viewer A",
          siteContentUrl: "site",
          identity: { deploymentId: "cloud", siteId: "site", userId: restores === 1 ? "a" : "b" },
        },
      });
    if (expired && (entry === "request" || path.includes("/branches") || path.includes("/events/")))
      return Response.json(
        { error: { code: "sign-in-required" } },
        { status: 401, headers: { "tableau-service-error": "1" } },
      );
    if (path.endsWith("/definitions"))
      return Response.json({
        definitions: [
          {
            id: "example",
            displayName: "Example",
            ownership: "personal",
            status: "connected",
            setup: { credential: true, oauth: false },
            account: { id: "a", name: "Account A" },
          },
        ],
      });
    if (path.endsWith("/user/repos"))
      return Response.json([{ full_name: "a/repo", default_branch: "main", private: true }]);
    return Response.json([]);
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  await settle();
  assert.match(node("identity").textContent, /Viewer A/);
  node("method").value = "GET";
  node("path").value = "/auth.test";
  node("definition").value = "example";
  expired = true;
  if (app === "github") {
    if (entry === "pager") {
      node("repository").value = "a/repo";
      node("repository").onchange!();
    } else node("reload").click();
  } else if (entry === "events") node("events").click();
  else node("send").click();
  await settle();
  return { node, calls };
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
    assert.equal(calls.filter((path) => path.endsWith("/restore")).length, 2);
  });
}
