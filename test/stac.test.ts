import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { loadCatalog } from "../src/catalog/index.ts";
import earth from "../src/catalog/templates/stac-earth-search.json" with { type: "json" };
import planetary from "../src/catalog/templates/stac-planetary-computer.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { stacProvider } from "../src/extensions/stac/operations.ts";

const input = {
  bbox: [-123.2, 44.9, -122.7, 45.2],
  from: "2025-06-01T00:00:00Z",
  to: "2025-07-01T00:00:00Z",
  limit: 1,
};
const feature = {
  type: "Feature",
  id: "scene-1",
  collection: "sentinel-2-l2a",
  properties: { datetime: "2025-06-01T00:00:00Z", "eo:cloud_cover": 12.5, secret: "private" },
  assets: { red: { href: "https://secret.invalid/token", roles: ["data"], type: "image/tiff" } },
};
const op = (name: string) => stacProvider.operations.find((o) => o.name === `stac.${name}`)!;
async function run(
  name: string,
  body: unknown,
  args: unknown = input,
  provider = "earth-search",
  requests: ProviderRequest[] = [],
  status = 200,
) {
  const o = op(name);
  const result = await o.run({
    input: o.input.parse(args),
    options: o.options.parse({ provider, collection: "sentinel-2-l2a" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [["retry-after", "7"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
  return z.json().parse(o.output.parse(result));
}
test("STAC public templates and bounded contracts", () => {
  loadCatalog([earth, planetary]);
  new Extensions({ providerPackages: [stacProvider] });
  assert.equal(stacProvider.operations.length, 3);
  assert.equal(
    op("items.search").input.safeParse({ ...input, bbox: [170, 0, -170, 5] }).success,
    false,
  );
  assert.equal(
    op("items.search").input.safeParse({ ...input, url: "https://evil.invalid" }).success,
    false,
  );
});
test("STAC projects metadata and asset roles without hrefs or arbitrary properties", async () => {
  const requests: ProviderRequest[] = [];
  const r = (await run(
    "items.search",
    { type: "FeatureCollection", features: [feature], links: [] },
    input,
    "earth-search",
    requests,
  )) as { items: unknown[]; next: null };
  assert.equal(r.next, null);
  assert.ok(!JSON.stringify(r).includes("secret"));
  assert.equal(requests[0]?.credentials, "omit");
  assert.equal(requests[0]?.host, earth.definition.apiHosts[0]);
  assert.equal(
    new URL(requests[0]!.path, earth.definition.apiHosts[0]).searchParams.get("collections"),
    "sentinel-2-l2a",
  );
  await run("item.get", feature, { id: "scene-1" });
  await assert.rejects(run("item.get", feature, { id: "other" }));
});
test("STAC next links preserve both provider-specific tokens and complete search context", async () => {
  for (const [provider, base, token] of [
    ["earth-search", earth.definition.apiHosts[0], "next"],
    ["planetary-computer", planetary.definition.apiHosts[0], "token"],
  ] as const) {
    const params = new URLSearchParams({
      collections: "sentinel-2-l2a",
      bbox: input.bbox.join(","),
      datetime: `${input.from}/${input.to}`,
      limit: "1",
    });
    const next = `${base}/search?${params}&${token}=abc%3Adef%2B`;
    const page = {
      type: "FeatureCollection",
      features: [feature],
      links: [{ rel: "next", href: next, method: "GET" }],
    };
    assert.equal(
      ((await run("items.search", page, input, provider)) as { next: string }).next,
      next,
    );
    const requests: ProviderRequest[] = [];
    await run(
      "items.search",
      { ...page, links: [] },
      { ...input, cursor: next },
      provider,
      requests,
    );
    assert.ok(requests[0]?.path.endsWith(`${token}=abc%3Adef%2B`));
    for (const bad of [
      next.replace("sentinel-2-l2a", "other"),
      next + "&filter=private",
      next.replace("/search?", "/collections?"),
      next.replace("https://", "https://evil.invalid/"),
    ])
      await assert.rejects(
        run("items.search", { ...page, links: [{ rel: "next", href: bad }] }, input, provider),
      );
  }
});
test("STAC rejects mismatched collection, too many features and propagates rates once", async () => {
  await assert.rejects(
    run("items.search", {
      type: "FeatureCollection",
      features: [{ ...feature, collection: "other" }],
      links: [],
    }),
  );
  await assert.rejects(
    run("items.search", { type: "FeatureCollection", features: [feature, feature], links: [] }),
  );
  const requests: ProviderRequest[] = [];
  await assert.rejects(
    run("items.search", { private: "hidden" }, input, "earth-search", requests, 429),
    (e: unknown) =>
      e instanceof Error &&
      "retryAfterSeconds" in e &&
      e.retryAfterSeconds === 7 &&
      !e.message.includes("hidden"),
  );
  assert.equal(requests.length, 1);
});

test("both STAC providers return JSON assets with optional metadata absent", async () => {
  for (const provider of ["earth-search", "planetary-computer"]) {
    for (const metadata of [
      {},
      { type: "image/tiff" },
      { title: "Red" },
      { type: "image/tiff", title: "Red" },
    ]) {
      const body = {
        ...feature,
        assets: { red: { href: "https://private.invalid", ...metadata } },
      };
      const expected = [{ key: "red", roles: [], ...metadata }];
      const detail = await run("item.get", body, { id: feature.id }, provider);
      assert.deepEqual((detail as { assets: unknown[] }).assets, expected);
      const page = await run(
        "items.search",
        { type: "FeatureCollection", features: [body], links: [] },
        input,
        provider,
      );
      assert.deepEqual((page as { items: { assets: unknown[] }[] }).items[0]?.assets, expected);
    }
  }
});
