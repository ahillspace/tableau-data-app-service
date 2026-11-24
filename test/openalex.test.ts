import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { openalexProvider } from "../src/extensions/openalex/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const work = {
  id: "https://openalex.org/W1",
  doi: "https://doi.org/10.1038/nphys1170",
  display_name: "Study",
  publication_year: 2025,
  publication_date: "2025-01-01",
  type: "article",
  cited_by_count: 7,
  locations: [
    {
      doi: "https://doi.org/10.9999/secondary",
      pdf_url: "https://private.test/file.pdf",
      source: { id: "https://openalex.org/S1", display_name: "Journal" },
    },
  ],
  open_access: { is_oa: true, oa_status: "gold", oa_url: "https://private.test" },
};
async function call(n: number, body: unknown, input?: unknown, status = 200) {
  const op = openalexProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input ?? op.example),
    options: {},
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
const page = (results: unknown[]) => ({
  meta: { count: 1, per_page: 20, next_cursor: "opaque+/==", cost_usd: 0.001 },
  results,
});
test("OpenAlex sealed Bearer template and registered schemas", () => {
  new Extensions({ providerPackages: [openalexProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/openalex.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.authentication.method, "static");
  const r = {
    target: "/works",
    url: new URL("https://api.openalex.org/works"),
    headers: [] as [string, string][],
  };
  placeCredential(r, t.definition.credentialPlacement, { accessToken: "fixture-key" });
  assert.deepEqual(r.headers, [["authorization", "Bearer fixture-key"]]);
  assert.ok(!r.url.search.includes("fixture-key"));
});
test("OpenAlex DOI work identity accepts documented secondary DOI while stripping PDF/OA URLs", async () => {
  for (const doi of ["10.1038/nphys1170", "10.9999/secondary"]) {
    const { output, request } = await call(0, work, { doi });
    assert.ok(request?.path.startsWith(`/works/${encodeURIComponent(`doi:${doi}`)}?`));
    assert.ok(!JSON.stringify(output).includes("private.test"));
  }
  await assert.rejects(call(0, work, { doi: "10.0000/wrong" }), {
    code: "provider-invalid-response",
  });
});
test("OpenAlex work cursor filters, costs and all six author/topic/funder entity routes", async () => {
  const { output, request } = await call(1, page([work]), {
    fromYear: 2024,
    untilYear: 2025,
    authorId: "A1",
    topicId: "T1",
    funderId: "F1",
    cursor: "opaque+/==",
  });
  assert.equal((output as { meta: { cost_usd: number } }).meta.cost_usd, 0.001);
  const q = new URL(request!.path, request!.host).searchParams;
  assert.equal(q.get("cursor"), "opaque+/==");
  assert.ok(q.get("filter")?.includes("funders.id:F1"));
  for (const n of [2, 3, 4, 5, 6, 7]) {
    const op = openalexProvider.operations[n]!;
    const entity = op.name.split(".")[1]!;
    const input = op.input.parse(op.example) as { id?: string };
    const prefix = entity === "authors" ? "A" : entity === "topics" ? "T" : "F";
    const item = {
      id: `https://openalex.org/${input.id ?? `${prefix}1`}`,
      display_name: "Entity",
      works_count: 2,
      cited_by_count: 3,
    };
    const v = await call(n, n % 2 === 0 ? page([item]) : item);
    assert.ok(v.request?.path.startsWith(`/${entity}`));
  }
});
test("OpenAlex bounds, wrong entity, malformed and HTTP429 are not silently successful", async () => {
  assert.throws(() =>
    openalexProvider.operations[1]!.input.parse({ fromYear: 2000, untilYear: 2025 }),
  );
  await assert.rejects(call(0, { ...work, id: "https://evil.test/W1" }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, {}), { code: "provider-invalid-response" });
  await assert.rejects(call(1, {}, undefined, 429), { code: "provider-rate-limited" });
});
