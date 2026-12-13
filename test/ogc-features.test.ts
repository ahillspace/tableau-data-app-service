import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { ogcfeaturesProvider as provider } from "../src/extensions/ogc-features/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  apiBase: "https://geo.example.invalid/ogc",
  collectionId: "lakes",
  fields: ["name", "rank"],
  cursorParameters: ["offset"],
};
async function call(
  n: number,
  body: unknown,
  input: unknown = provider.operations[n]!.example,
  status = 200,
  binding: unknown = options,
) {
  const op = provider.operations[n]!;
  let request: ProviderRequest | undefined;
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(binding),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, output: op.output.parse(out) as Record<string, unknown> };
}
const body = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: 1,
      properties: { name: "Lake", rank: null, omit: "hidden" },
      geometry: { type: "Point", coordinates: [0, 0] },
    },
  ],
  numberMatched: 10,
  numberReturned: 1,
  links: [
    {
      rel: "next",
      type: "application/geo+json",
      href: "https://geo.example.invalid/ogc/collections/lakes/items?limit=25&offset=1",
    },
  ],
};
test("OGC public discovery metadata and locally projected GeoJSON preserve null, no geometry/link spill", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/ogc-features.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(
    (
      await call(0, {
        collections: [{ id: "lakes", title: "Lakes" }],
        links: [{ rel: "next", href: "https://elsewhere.invalid" }],
      })
    ).output.hasMoreCollections,
    true,
  );
  assert.equal((await call(1, { id: "lakes", title: "Lakes" })).output.id, "lakes");
  const p = await call(2, body);
  assert.equal(p.request?.path, "/collections/lakes/items?limit=25");
  assert.equal(p.output.nextCursor, "/collections/lakes/items?limit=25&offset=1");
  assert.ok(!JSON.stringify(p.output).includes("hidden"));
  assert.deepEqual((p.output.features as { properties: unknown }[])[0]!.properties, {
    name: "Lake",
    rank: null,
  });
  const next = await call(2, { ...body, links: [] }, { limit: 25, cursor: p.output.nextCursor });
  assert.equal(next.output.hasMore, false);
});
test("OGC validates next origin/collection/fixed query/parameter/duplicates and never follows links", async () => {
  for (const href of [
    "https://evil.invalid/ogc/collections/lakes/items?limit=25&offset=1",
    "https://geo.example.invalid/ogc/collections/other/items?limit=25&offset=1",
    "https://geo.example.invalid/ogc/collections/lakes/items?limit=999&offset=1",
    "?limit=25&filter=arbitrary",
    "?limit=25&offset=1&offset=2",
    "?limit=25&offset=1#fragment",
  ])
    await assert.rejects(call(2, { ...body, links: [{ rel: "next", href }] }), {
      code: "provider-invalid-response",
    });
  await assert.rejects(call(2, { ...body, numberReturned: 2 }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { id: "other" }), { code: "provider-invalid-response" });
  await assert.rejects(call(2, {}, undefined, 429), { code: "provider-rate-limited" });
});
test("OGC core filters remain fixed through cursor paging and invalid bbox/schema fail", async () => {
  const input = { limit: 1, bbox: [-10, 20, 10, 40], datetime: "2025-01-01T00:00:00Z" };
  const href = "?limit=1&bbox=-10%2C20%2C10%2C40&datetime=2025-01-01T00%3A00%3A00Z&offset=1";
  const p = await call(2, { ...body, links: [{ rel: "next", href }] }, input);
  assert.ok(p.request?.path.includes("bbox=-10%2C20%2C10%2C40"));
  assert.ok(p.output.nextCursor);
  assert.throws(() => provider.operations[2]!.input.parse({ ...input, bbox: [10, 20, -10, 40] }));
  await assert.rejects(
    call(2, { ...body, features: [{ type: "Feature", properties: { name: "Lake" } }], links: [] }),
    { code: "provider-invalid-response" },
  );
});

test("OGC rejects semantically repeated pages without rewriting advancing opaque cursors", async () => {
  const route = "/collections/lakes/items";
  const input = { limit: 1, cursor: `${route}?limit=1&offset=9` };
  for (const href of ["?limit=1&offset=9", "?offset=9&limit=1", "?offset=%39&%6cimit=1"]) {
    await assert.rejects(call(2, { ...body, links: [{ rel: "next", href }] }, input), {
      code: "provider-invalid-response",
    });
  }
  for (const href of ["?limit=1&offset=10", "?offset=10&limit=1"]) {
    const page = await call(2, { ...body, links: [{ rel: "next", href }] }, input);
    assert.equal(page.output.nextCursor, route + href);
    assert.equal(page.output.hasMore, true);
  }
  const binding = { ...options, cursorParameters: ["cursor"] };
  const filtered = {
    limit: 1,
    bbox: [-10, 20, 10, 40],
    datetime: "2025-01-01T00:00:00Z",
    cursor: `${route}?limit=1&bbox=-10%2C20%2C10%2C40&datetime=2025-01-01T00%3A00%3A00Z&cursor=opaque%2B%2F%3D`,
  };
  const fixed = "datetime=2025-01-01T00:00:00Z&bbox=-10,20,10,40&limit=1";
  await assert.rejects(
    call(
      2,
      {
        ...body,
        links: [{ rel: "next", href: `?cursor=opaque%2b%2f%3d&${fixed}` }],
      },
      filtered,
      200,
      binding,
    ),
    { code: "provider-invalid-response" },
  );
  const href = `?cursor=next%2b%2f%3d&${fixed}`;
  const page = await call(2, { ...body, links: [{ rel: "next", href }] }, filtered, 200, binding);
  assert.equal(page.output.nextCursor, route + href);
  assert.equal(page.output.hasMore, true);
  assert.equal(page.request?.path, filtered.cursor);
});
