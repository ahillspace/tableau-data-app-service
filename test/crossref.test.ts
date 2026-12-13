import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { crossrefProvider } from "../src/extensions/crossref/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const work = {
  DOI: "10.1038/nphys1170",
  type: "journal-article",
  title: ["Metadata"],
  source: "Crossref",
  publisher: "Publisher",
  "is-referenced-by-count": 12,
  "reference-count": 3,
  author: [{ given: "A", family: "Researcher" }],
  funder: [{ DOI: "10.13039/100000001", name: "Foundation", award: ["grant"] }],
  link: [{ URL: "https://private.test" }],
  reference: [{ DOI: "10.0000/other" }],
};
async function call(
  n: number,
  body: unknown,
  input?: unknown,
  contactEmail?: string,
  status = 200,
) {
  const op = crossrefProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input ?? op.example),
    options: op.options.parse(contactEmail ? { contactEmail } : {}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { output, request };
}
test("Crossref anonymous exact-host template and DOI lookup identity/provenance projection", async () => {
  new Extensions({ providerPackages: [crossrefProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/crossref.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.authentication.method, "none");
  const { output, request } = await call(0, { status: "ok", message: work });
  assert.equal(request?.path, "/works/10.1038%2Fnphys1170");
  assert.equal(request?.method, "GET");
  assert.ok(!JSON.stringify(output).includes("private.test"));
  assert.ok(JSON.stringify(output).includes("Crossref"));
  await assert.rejects(call(0, { status: "ok", message: { ...work, DOI: "10.0000/wrong" } }), {
    code: "provider-invalid-response",
  });
});
test("Crossref cursor query uses supported indexed sort, exact date/funder filters and only explicit contact", async () => {
  const input = {
    fromDate: "2025-01-01",
    untilDate: "2025-01-02",
    author: "Researcher",
    funderDoi: "10.13039/100000001",
    rows: 1,
    cursor: "opaque+/==",
  };
  const { output, request } = await call(
    1,
    { status: "ok", message: { "total-results": 2, "next-cursor": "next+/==", items: [work] } },
    input,
    "operator@example.invalid",
  );
  const q = new URL(request!.path, request!.host).searchParams;
  assert.equal(q.get("mailto"), "operator@example.invalid");
  assert.equal(q.get("cursor"), input.cursor);
  assert.equal(q.get("sort"), "indexed");
  assert.equal(q.get("query.author"), "Researcher");
  assert.ok(q.get("filter")?.includes("funder:10.13039/100000001"));
  assert.equal((output as { nextCursor: string }).nextCursor, "next+/==");
  const terminal = await call(1, {
    status: "ok",
    message: { "total-results": 0, "next-cursor": "still-returned", items: [] },
  });
  assert.equal((terminal.output as { nextCursor: null }).nextCursor, null);
  assert.ok(!terminal.request?.path.includes("mailto"));
});
test("Crossref invalid limits/envelopes and rate limits remain failures", async () => {
  assert.throws(() =>
    crossrefProvider.operations[1]!.input.parse({
      fromDate: "2020-01-01",
      untilDate: "2025-01-01",
    }),
  );
  await assert.rejects(call(1, { status: "failed", message: [] }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, {}, undefined, undefined, 429), { code: "provider-rate-limited" });
});

test("Crossref HTTP bounds publication windows by inclusive dates before dispatch", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [crossrefProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "crossref",
      displayName: "Crossref",
      ownership: "shared",
      authentication: { method: "none" },
      credentialPlacement: { kind: "bearer" },
      apiHosts: ["https://api.crossref.org"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { "crossref.works.search": { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: URL[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.crossref.org") return original(url, init);
    sent.push(url);
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        JSON.stringify({ status: "ok", message: { "total-results": 1, items: [work] } }),
      ]),
    };
  });
  const search = (fromDate: string, untilDate: string) =>
    f.call("/v1/capabilities/crossref/crossref.works.search", {
      bearer: f.app.bearer,
      body: { input: { fromDate, untilDate } },
    });
  for (const [fromDate, untilDate] of [
    ["2024-01-01", "2025-01-01"],
    ["2024-01-02", "2024-01-01"],
  ] as const) {
    const response = await search(fromDate, untilDate);
    assert.equal(response.status, 400, await response.clone().text());
    assert.equal((await response.json()).error.code, "invalid-request");
    assert.equal(sent.length, 0);
  }
  for (const [fromDate, untilDate] of [
    ["2024-01-01", "2024-01-01"],
    ["2024-01-01", "2024-12-31"],
    ["2025-01-01", "2026-01-01"],
  ] as const) {
    const response = await search(fromDate, untilDate);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).result.items, [
      crossrefProvider.operations[0]!.output.parse(work),
    ]);
    assert.equal(
      sent.at(-1)!.searchParams.get("filter"),
      `from-pub-date:${fromDate},until-pub-date:${untilDate}`,
    );
  }
  assert.equal(sent.length, 3);
});
