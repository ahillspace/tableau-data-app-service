import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(
  new URL("../scripts/specification/template.js", import.meta.url),
  "utf8",
);
const guide = readFileSync(new URL("../docs/specification.html", import.meta.url), "utf8");
const model = JSON.parse(guide.match(/const MODEL = (.*);/)![1]!);

function viewer(hash = "#overview") {
  const scrolled: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const nodes = new Map<string, ReturnType<typeof node>>();
  function node(id: string) {
    return {
      id,
      dataset: {} as Record<string, string>,
      value: "",
      innerHTML: "",
      hidden: false,
      textContent: "",
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      scrollIntoView() {
        scrolled.push(id);
      },
    };
  }
  function get(id: string) {
    if (!nodes.has(id)) nodes.set(id, node(id));
    return nodes.get(id)!;
  }
  const location = { hash, protocol: "file:" };
  const history: string[] = [];
  runInNewContext(script, {
    MODEL: model,
    document: {
      querySelector: get,
      querySelectorAll: () => [],
      getElementById: (id: string) => (id === "doc-running-install" ? get(id) : null),
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        listeners.set(name, listener);
      },
    },
    window: {
      scrollTo: () => scrolled.push("window"),
      addEventListener() {},
    },
    location,
    history: {
      pushState: (_state: unknown, _title: string, next: string) => {
        history.push(next);
        location.hash = next;
      },
      replaceState: (_state: unknown, _title: string, next: string) => {
        location.hash = next;
      },
    },
    setTimeout: () => 0,
  });
  const initialScrolled = [...scrolled];
  scrolled.length = 0;
  return { scrolled, initialScrolled, location, history, listeners, get };
}

test("selecting a guide without a section brings its reader into view", () => {
  const page = viewer();
  const button = { dataset: { document: "running" } };
  page.listeners.get("click")!({
    target: {
      closest: (selector: string) =>
        ["[data-document]", "#document-nav button[data-document]"].includes(selector)
          ? button
          : null,
    },
  });
  assert.equal(page.location.hash, "#documents/running");
  assert.equal(page.get("#document-body").dataset.document, "running");
  assert.equal(page.scrolled.at(-1), ".document-reader");
});

test("a direct section link still lands on its heading", () => {
  const page = viewer("#documents/running/install");
  // Initialization routes the real incoming fragment before listeners are exercised.
  assert.equal(page.location.hash, "#documents/running/install");
  const link = {
    classList: { contains: () => false },
    getAttribute: () => "#documents/running/install",
  };
  let prevented = false;
  page.listeners.get("click")!({
    target: { closest: (selector: string) => (selector === 'a[href^="#"]' ? link : null) },
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(page.scrolled.at(-1), "doc-running-install");
});

test("a bare Documents URL keeps the view landing above the document choices", () => {
  const page = viewer("#documents");
  assert.equal(page.initialScrolled.at(-1), "window");
  assert.equal(page.location.hash, "#documents");
});

test("returning through the Documents tab keeps choices visible after reading a guide", () => {
  const page = viewer("#documents/running");
  for (const hash of ["#overview", "#documents"]) {
    const link = {
      classList: { contains: () => false },
      getAttribute: () => hash,
    };
    page.scrolled.length = 0;
    page.listeners.get("click")!({
      target: { closest: (selector: string) => (selector === 'a[href^="#"]' ? link : null) },
      preventDefault() {},
    });
    assert.deepEqual(page.scrolled, ["window"]);
  }
  assert.equal(page.get("#document-body").dataset.document, "running");
  assert.equal(page.location.hash, "#documents");
});

test("ordinary reader content clicks preserve the section and reading position", () => {
  const page = viewer("#documents/running/install");
  const body = page.get("#document-body");
  page.listeners.get("click")!({
    target: { closest: (selector: string) => (selector === "[data-document]" ? body : null) },
  });
  assert.equal(page.location.hash, "#documents/running/install");
  assert.deepEqual(page.scrolled, []);
  assert.deepEqual(page.history, []);
});

test("an internal reader link prevents native navigation and adds one destination", () => {
  const page = viewer("#documents/running/install");
  const body = page.get("#document-body");
  const link = {
    classList: { contains: () => false },
    getAttribute: () => "#documents/storage",
  };
  let prevented = false;
  page.listeners.get("click")!({
    target: {
      closest: (selector: string) => {
        if (selector === "[data-document]") return body;
        if (selector === 'a[href^="#"]') return link;
        return null;
      },
    },
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(page.location.hash, "#documents/storage");
  assert.deepEqual(page.history, ["#documents/storage"]);
  assert.equal(page.get("#document-body").dataset.document, "storage");
});

function followLink(page: ReturnType<typeof viewer>, hash: string) {
  const link = {
    classList: { contains: () => false },
    getAttribute: () => hash,
  };
  page.listeners.get("click")!({
    target: { closest: (selector: string) => (selector === 'a[href^="#"]' ? link : null) },
    preventDefault() {},
  });
}

test("an external flow owner clears the preceding module's dependency graph", () => {
  const page = viewer("#modules/http");
  assert.match(page.get("#module-dependencies").innerHTML, /Dependency direction \/ HTTP surface/);
  followLink(page, "#flows/1/3");
  assert.match(page.get("#step-detail").innerHTML, /href="#modules\/tableau"/);
  followLink(page, "#modules/tableau");
  assert.match(page.get("#module-inspector").innerHTML, /<h3>Tableau Cloud<\/h3>/);
  assert.equal(page.get("#module-dependencies").hidden, true);
  assert.equal(page.get("#module-dependencies").innerHTML, "");
  followLink(page, "#modules/connections");
  assert.equal(page.get("#module-dependencies").hidden, false);
  assert.match(page.get("#module-dependencies").innerHTML, /Dependency direction \/ Connections/);
});

test("direct external owner links show details without an unrelated dependency graph", () => {
  for (const id of ["tableau", "workspace-db", "objects", "heroku"]) {
    const page = viewer(`#modules/${id}`);
    const name = model.system.nodes.find((node: { id: string }) => node.id === id).name;
    assert.match(page.get("#module-inspector").innerHTML, new RegExp(`<h3>${name}</h3>`));
    assert.equal(page.get("#module-dependencies").hidden, true);
    assert.equal(page.get("#module-dependencies").innerHTML, "");
  }
});

test("package discovery ends at installed packages and retains both API links", () => {
  const page = viewer("#flows/14/1");
  assert.equal(
    page.get("#flow-current").textContent,
    "Step 1 / Provider packages / Operator tools → HTTP surface → Provider packages",
  );
  const detail = page.get("#step-detail").innerHTML;
  assert.match(detail, /GET \/v1\/admin\/provider-operations/);
  assert.match(detail, /GET \/v1\/admin\/packages\/\{id\}\/operations\/\{name\}/);
  assert.equal((detail.match(/href="#api\//g) || []).length, 2);
  assert.doesNotMatch(detail, /Provider packages → Provider APIs/);
});

test("native forwarding still shows its real external provider hop", () => {
  const page = viewer("#flows/4/4");
  assert.equal(page.get("#flow-name").textContent, "Shared provider call");
  assert.equal(page.get("#flow-current").textContent, "Step 4 / Router / Router → Provider APIs");
  assert.match(page.get("#step-detail").innerHTML, /Router → Provider APIs/);
});
