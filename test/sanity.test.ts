import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { sanityProvider } from "../src/extensions/sanity/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/sanity-published-read-token.json", import.meta.url),
    "utf8",
  ),
);
template.definition.apiHosts = ["https://project123.api.sanity.io/v2025-02-19"];
const checked = validateDefinition(
  { ...template.definition, id: "sanity-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [sanityProvider] });
const options = {
  projectId: "project123",
  dataset: "production",
  contentTypes: [
    {
      name: "article",
      fields: [
        { name: "title", path: "title" },
        { name: "slug", path: "slug.current" },
      ],
    },
  ],
};
const doc = {
  _id: "article123",
  _type: "article",
  fields: { title: "Published", slug: "published", secret: "removed" },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of sanityProvider.operations)
  test(`${descriptor.name} registered published-only wire`, async () => {
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options },
      definition,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    const value = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const url = destination(definition, req.path, req.host).url;
          assert.equal(
            url.href,
            "https://project123.api.sanity.io/v2025-02-19/data/query/production?perspective=published&resultSourceMap=false",
          );
          assert.equal(req.method, "POST");
          const body = JSON.parse(req.body as string);
          assert.equal(body.returnQuery, false);
          assert.ok(!("perspective" in body));
          assert.match(body.query, /drafts\.\*\*/);
          assert.match(body.query, /versions\.\*\*/);
          assert.equal(body.params.type, "article");
          return response({
            result: descriptor.name.endsWith("count") ? 1 : [doc],
            ms: 2,
            query: "secret",
          });
        },
      },
    });
    op.output.parse(value);
    assert.ok(!JSON.stringify(value).includes("secret"));
  });
const op = sanityProvider.operations[0]!;
const run = (body: unknown, input: unknown = op.example, status = 200) =>
  op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("named values stay parameterized and keyset lookahead remains bounded", async () => {
  let body: any;
  const value = await op.run({
    input: op.input.parse({
      type: "article",
      limit: 1,
      filters: [{ field: "title", value: 'x"] | secrets' }],
    }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        body = JSON.parse(req.body as string);
        return response({ result: [doc, { ...doc, _id: "article124" }] });
      },
    },
  });
  assert.equal(body.params.filter0, 'x"] | secrets');
  assert.ok(!body.query.includes("secrets"));
  assert.equal((op.output.parse(value) as { nextAfter: string }).nextAfter, "article123");
});
test("drafts, wrong types, raw GROQ, rich objects and failed HTTP never pass", async () => {
  for (const result of [
    [{ ...doc, _id: "drafts.article123" }],
    [{ ...doc, _type: "secret" }],
    [{ ...doc, fields: { title: { body: "rich" } } }],
  ])
    await assert.rejects(() => run({ result }));
  assert.equal(op.input.safeParse({ type: "article", query: "*[]" }).success, false);
  await assert.rejects(() => run({ result: [] }, { type: "article" }, 403));
  await assert.rejects(() => run({}, op.example, 429));
  assert.equal(
    op.options.safeParse({ ...options, projectId: "other.api.sanity.io" }).success,
    false,
  );
});
