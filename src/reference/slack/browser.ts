import type source from "../../extensions/slack/index-data.json";
import type supplemental from "../../extensions/slack/surfaces.json";
import { createService, ServiceError } from "../../sdk/index.ts";

type Index = Omit<typeof source, "methods"> & {
  methods: ((typeof source.methods)[number] & {
    operation: string | null;
    supportReason: string;
  })[];
  supplemental: typeof supplemental;
};
const sections = {
  all: "All entries",
  methods: "Web API methods",
  events: "Events",
  endpoints: "Other API endpoints",
  workflows: "Workflows",
  inbound: "Inbound callbacks",
  references: "Platform references",
};
type Section = keyof typeof sections;
type Entry = {
  section: Exclude<Section, "all">;
  title: string;
  tag: string;
  source: string;
  operation?: string | null;
  description?: string;
  fields: [string, string][];
  search: string;
};
type Content = Omit<Entry, "search">;
const words = (value: string) =>
  value.replaceAll("-", " ").replace(/\bjsonl?\b/gi, (word) => word.toUpperCase());
function entries(index: Index): Entry[] {
  const rows: Content[] = [];
  for (const m of index.methods) {
    const scopes = Object.entries(m.scopes)
      .map(([token, scopes]) => token + " · " + (scopes ?? []).join(", "))
      .join("\n");
    const args = m.arguments
      .filter((a) => a.name !== "token")
      .map((a) => a.name + (a.type ? " · " + a.type : "") + (a.required ? " · required" : ""))
      .join("\n");
    rows.push({
      section: "methods",
      title: m.name,
      tag: m.operation ? "Named operation" : m.deprecated ? "Deprecated" : "Reference",
      source: m.docsUrl,
      operation: m.operation,
      description: m.purpose ?? "",
      fields: [
        ["HTTP method", m.httpMethod ?? ""],
        ["Coverage", words(m.supportReason)],
        ["Token scopes", scopes],
        [
          "Rate limit",
          m.rateLimitTier === "t5"
            ? "Special rate limits"
            : (m.rateLimitTier?.replace(/^t([1-4])$/, "Tier $1") ?? ""),
        ],
        ["Arguments", args],
        ["Content types", m.contentTypes.join(", ")],
      ],
    });
  }
  for (const e of index.events)
    rows.push({
      section: "events",
      title: e.name,
      tag: e.deprecated ? "Deprecated" : e.modes.join(" · "),
      source: e.docsUrl,
      description: e.purpose,
      fields: [
        ["Delivery", e.modes.join(", ")],
        ["Event type", e.type],
        ["Message subtype", e.subtype ?? ""],
        ["Scopes", e.scopes.join(", ")],
      ],
    });
  for (const e of index.supplemental.endpoints)
    rows.push({
      section: "endpoints",
      title: e.method + " " + e.path,
      tag: words(e.domain),
      source: e.source,
      operation: e.namedOperation,
      description: e.availability,
      fields: [
        ["API base", e.apiHost],
        ["Authentication", e.authentication],
        ["Native routing", e.nativeRouting],
      ],
    });
  for (const w of index.supplemental.workflows)
    rows.push({
      section: "workflows",
      title: w.operation,
      tag: "Named operation",
      operation: w.operation,
      source: w.source,
      description: w.transfer,
      fields: [["Slack methods", w.methods.join(", ")]],
    });
  for (const b of index.supplemental.inbound)
    rows.push({
      section: "inbound",
      title: b.type,
      tag: "Callback",
      source: b.source,
      fields: [
        ["Template", b.template],
        ["Transport", words(b.transport)],
        ["Acknowledgment", words(b.acknowledgment)],
      ],
    });
  for (const group of index.references)
    for (const ref of group.entries)
      rows.push({
        section: "references",
        title: ref.name,
        tag: words(group.id),
        source: ref.docsUrl,
        fields: [
          ["Collection", words(group.id)],
          ["Kind", words(group.kind)],
        ],
      });
  return rows.map((row) => ({
    ...row,
    search: [
      row.title,
      row.tag,
      row.operation,
      row.description,
      sections[row.section],
      ...row.fields.map(([, v]) => v),
    ]
      .join(" ")
      .toLowerCase(),
  }));
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}
function item(row: Entry) {
  const card = element("details"),
    summary = element("summary"),
    title = element("span", row.title),
    tag = element("span", row.tag);
  title.className = "entry-title";
  tag.className = "kind";
  summary.append(title, tag);
  card.append(summary);
  card.addEventListener("toggle", () => {
    if (!card.open || card.children.length > 1) return;
    const details = element("div");
    details.className = "details";
    if (row.description) details.append(element("p", row.description));
    const list = element("dl");
    if (row.operation) list.append(element("dt", "Named operation"), element("dd", row.operation));
    for (const [label, value] of row.fields)
      if (value) list.append(element("dt", label), element("dd", value));
    details.append(list);
    const url = new URL(row.source);
    if (url.protocol === "https:") {
      const link = element("a", "Slack documentation");
      link.href = url.href;
      details.append(link);
    }
    card.append(details);
  });
  return card;
}
function showIndex(index: Index) {
  const search = document.querySelector<HTMLInputElement>("#search")!,
    named = document.querySelector<HTMLInputElement>("#named")!;
  const nav = document.querySelector<HTMLElement>("#sections")!,
    here = document.querySelector<HTMLElement>("#entries")!,
    count = document.querySelector<HTMLOutputElement>("#count")!,
    heading = document.querySelector<HTMLElement>("#list-heading")!,
    more = document.querySelector<HTMLButtonElement>("#more")!;
  const data = entries(index),
    url = new URL(location.href),
    initial = url.searchParams.get("section") ?? "all";
  let section: Section = Object.hasOwn(sections, initial) ? (initial as Section) : "all",
    limit = 40;
  search.value = url.searchParams.get("q") ?? "";
  named.checked = url.searchParams.get("named") === "1";
  const buttons = new Map<Section, HTMLButtonElement>();
  for (const [key, label] of Object.entries(sections)) {
    const bucket = key as Section,
      b = element("button", label);
    b.type = "button";
    b.append(
      element(
        "span",
        String(bucket === "all" ? data.length : data.filter((d) => d.section === bucket).length),
      ),
    );
    b.onclick = () => {
      section = bucket;
      limit = 40;
      render();
    };
    nav.append(b);
    buttons.set(bucket, b);
  }
  let matches: Entry[] = [];
  function showNext(start: number) {
    const fragment = document.createDocumentFragment();
    for (const row of matches.slice(start, limit)) fragment.append(item(row));
    here.append(fragment);
    more.hidden = limit >= matches.length;
  }
  function render() {
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    matches = data.filter(
      (row) =>
        (section === "all" || row.section === section) &&
        (!named.checked || Boolean(row.operation)) &&
        terms.every((word) => row.search.includes(word)),
    );
    heading.textContent = sections[section];
    count.value =
      matches.length.toLocaleString() + " " + (matches.length === 1 ? "entry" : "entries");
    for (const [key, b] of buttons) b.setAttribute("aria-pressed", String(key === section));
    here.replaceChildren();
    if (!matches.length) {
      const p = element("p", "No entries match these filters.");
      p.className = "empty";
      here.append(p);
    }
    showNext(0);
    url.searchParams.delete("section");
    url.searchParams.delete("named");
    url.searchParams.delete("q");
    if (section !== "all") url.searchParams.set("section", section);
    if (named.checked) url.searchParams.set("named", "1");
    if (search.value.trim()) url.searchParams.set("q", search.value.trim());
    history.replaceState(null, "", url);
  }
  search.oninput = named.onchange = () => {
    limit = 40;
    render();
  };
  more.onclick = () => {
    const start = limit;
    limit += 40;
    showNext(start);
    const next = here.children.item(start)?.querySelector("summary");
    next?.focus();
  };
  render();
}

const service = createService({ origin: location.origin, appId: "tdas-slack-reference" });
const signIn = document.querySelector<HTMLButtonElement>("#sign-in")!,
  retry = document.querySelector<HTMLButtonElement>("#retry")!,
  download = document.querySelector<HTMLButtonElement>("#download")!,
  status = document.querySelector<HTMLElement>("#status")!;
let authorizedIndex: Blob | undefined;

function failed(error: unknown, signingIn = false) {
  const needsSignIn =
    signingIn || (error instanceof ServiceError && error.code === "sign-in-required");
  status.textContent = needsSignIn
    ? signingIn && error instanceof Error
      ? `Sign-in could not be completed. ${error.message} Try signing in again.`
      : "Sign in with Tableau to browse this reference. No Slack connection is required."
    : error instanceof Error
      ? `The index could not be loaded. ${error.message}`
      : "The index could not be loaded. Try again.";
  signIn.hidden = !needsSignIn;
  retry.hidden = needsSignIn;
}

async function load(signInRequested = false) {
  signIn.disabled = retry.disabled = true;
  status.textContent = signInRequested
    ? "Complete Tableau sign-in in the popup."
    : "Loading the reference…";
  let signingIn = signInRequested;
  try {
    // Called from the sign-in click, this opens the popup before the first await.
    if (signInRequested) await service.signIn();
    signingIn = false;
    const response = await service.request("/v1/tools/providers/slack.json");
    const bytes = await response.arrayBuffer();
    const index = JSON.parse(new TextDecoder().decode(bytes)) as Index;
    showIndex(index);
    authorizedIndex = new Blob([bytes], { type: "application/json" });
    download.hidden = false;
    document.querySelector<HTMLElement>("#reference-layout")!.hidden = false;
    document.querySelector<HTMLAnchorElement>("#skip-search")!.hidden = false;
    signIn.hidden = retry.hidden = true;
    status.textContent = "";
  } catch (error) {
    failed(error, signingIn);
  } finally {
    signIn.disabled = retry.disabled = false;
  }
}

signIn.onclick = () => void load(true);
retry.onclick = () => void load();
download.onclick = () => {
  if (!authorizedIndex) return;
  const href = URL.createObjectURL(authorizedIndex);
  const link = element("a");
  link.href = href;
  link.download = "slack.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
};
signIn.hidden = false;
