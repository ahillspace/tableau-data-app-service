import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { contentfulProvider, contentfulRegions } from "../src/extensions/contentful/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [contentfulProvider] });
const options = {
  spaceId: "space1",
  environmentId: "production",
  contentTypes: [{ id: "article", fields: ["title"] }],
};
const entry = {
  sys: { id: "article123", type: "Entry", contentType: { sys: { id: "article" } } },
  fields: { title: "Published", secret: "removed" },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const region of ["us", "eu"] as const)
  for (const descriptor of contentfulProvider.operations)
    test(`${region} ${descriptor.name} real delivery template`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(
            `../src/catalog/templates/contentful-${region}-delivery-token.json`,
            import.meta.url,
          ),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: `fixture-${region}` },
        { siteIds: new Set() },
      );
      assert.deepEqual(checked.errors, []);
      const definition = {
        ...checked.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition;
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options: { ...options, region } },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const metadata = descriptor.name.includes("content-types");
      const value = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse({ ...options, region }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            const url = destination(definition, req.path, req.host).url;
            assert.equal(url.origin, contentfulRegions[region]);
            assert.equal(
              url.pathname,
              `/spaces/space1/environments/production/${metadata ? "content_types" : "entries"}`,
            );
            assert.equal(url.searchParams.has("access_token"), false);
            if (!metadata) {
              assert.equal(url.searchParams.get("select"), "sys,fields.title");
              assert.equal(url.searchParams.get("include"), "0");
              assert.equal(url.searchParams.get("content_type"), "article");
            }
            return response({
              total: 1,
              skip: 0,
              limit: metadata ? 50 : descriptor.name.endsWith("get") ? 1 : 50,
              items: metadata
                ? [
                    {
                      sys: { id: "article", type: "ContentType" },
                      name: "Article",
                      fields: [
                        { id: "title", name: "Title", type: "Symbol", validations: ["secret"] },
                      ],
                    },
                  ]
                : [entry],
            });
          },
        },
      });
      const output = op.output.parse(value) as object;
      assert.deepEqual(Object.keys(output).sort(), ["httpStatus", "nextSkip", "result"]);
      assert.ok(!JSON.stringify(value).includes("secret"));
    });
const op = contentfulProvider.operations[1]!;
const run = (body: unknown, status = 200) =>
  op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("paging is bounded and missing published entries stay empty", async () => {
  const result = op.output.parse(await run({ total: 200, skip: 0, limit: 50, items: [entry] })) as {
    nextSkip: number;
  };
  assert.equal(result.nextSkip, 1);
  await run({ total: 0, skip: 0, limit: 50, items: [] });
});
test("wrong content, rich objects and bad statuses fail", async () => {
  for (const body of [
    {
      total: 1,
      skip: 0,
      limit: 1,
      items: [{ ...entry, fields: { title: { nodeType: "document" } } }],
    },
    {
      total: 1,
      skip: 0,
      limit: 1,
      items: [{ ...entry, sys: { ...entry.sys, contentType: { sys: { id: "other" } } } }],
    },
  ])
    await assert.rejects(() => run(body));
  await assert.rejects(() => run({}, 403));
  await assert.rejects(() => run({}, 429));
  assert.equal(op.options.safeParse({ ...options, region: "preview" }).success, false);
});

test("Contentful lists keep page totals when the next offset exceeds the v1 input range", async () => {
  for (const operation of contentfulProvider.operations.filter((operation) =>
    operation.name.endsWith(".list"),
  )) {
    const item = operation.name.includes("content-types")
      ? { sys: { id: "article", type: "ContentType" }, name: "Article", fields: [] }
      : entry;
    for (const [skip, total, nextSkip] of [
      [9999, 10002, 10000],
      [10000, 10002, null],
      [10000, 10001, null],
    ] as const) {
      const result = operation.output.parse(
        await operation.run({
          input: operation.input.parse({ ...(operation.example as object), skip, limit: 1 }),
          options: operation.options.parse(options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              return response({ total, skip, limit: 1, items: [item] });
            },
          },
        }),
      ) as { nextSkip: number | null; result: { skip: number; total: number; items: unknown[] } };
      assert.equal(result.result.items.length, 1);
      assert.equal(result.nextSkip, nextSkip);
      assert.equal(result.result.skip, skip);
      assert.equal(result.result.total, total);
    }
  }
});
