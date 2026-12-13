import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { sanityProvider } from "../src/extensions/sanity/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { destination } from "../src/router/router.ts";
import { intakeFixture } from "./support/intake.ts";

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
  body: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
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

test("Sanity preserves 64-bit scalar and array content and rejects unsafe numeric filter values", async () => {
  const raw =
    '{"result":[{"_id":"article123","_type":"article","fields":{"title":9007199254740993,"slug":[-9007199254740993,1.25,"9007199254740993",9007199254740991]}}]}';
  for (const index of [0, 1]) {
    const descriptor = sanityProvider.operations[index]!;
    const value = await descriptor.run({
      input: descriptor.input.parse(
        index === 0 ? { type: "article" } : { type: "article", id: "article123" },
      ),
      options: descriptor.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response(raw);
        },
      },
    });
    const parsed = descriptor.output.parse(value) as { documents: { fields: unknown }[] };
    assert.deepEqual(parsed.documents[0]!.fields, {
      title: "9007199254740993",
      slug: ["-9007199254740993", 1.25, "9007199254740993", Number.MAX_SAFE_INTEGER],
    });
  }
  for (const index of [0, 2]) {
    assert.equal(
      sanityProvider.operations[index]!.input.safeParse({
        type: "article",
        filters: [{ field: "title", value: Number("9007199254740993") }],
      }).success,
      false,
    );
  }
});

test("Sanity HTTP refuses unsafe list/count filters and preserves parameter and result types", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [sanityProvider]);
  t.after(() => f.close());
  const names = sanityProvider.operations.map((o) => o.name);
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "sanity",
      displayName: "Sanity fixture",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-sanity" },
      apiHosts: definition.apiHosts,
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        names.map((name) => [name, { enabled: true, contractMajor: 1, options }]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: { query: string; params: Record<string, unknown> }[] = [];
  let metadataField: string | undefined;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "project123.api.sanity.io") return original(url, init);
    const request = JSON.parse(String(init.body));
    sent.push(request);
    if (metadataField)
      return response(
        JSON.stringify({
          result: [
            {
              _id: "9007199254740993",
              _type: "article",
              fields: { title: "valid" },
              [metadataField]: "numeric-placeholder",
            },
          ],
        }).replace('"numeric-placeholder"', "9007199254740993"),
      );
    return response(
      request.query.startsWith("count(")
        ? { result: 1, ms: 1.25 }
        : '{"result":[{"_id":"article123","_type":"article","fields":{"title":9007199254740993,"slug":[-9007199254740993,1.25,"9007199254740993"]}}],"ms":1.25}',
    );
  });
  for (const kind of ["list", "count"]) {
    for (const literal of [
      "9007199254740993",
      "-9007199254740993",
      "9007199254740993.0",
      "9.007199254740993e15",
    ]) {
      const response = await fetch(`${f.origin}/v1/capabilities/sanity/sanity.documents.${kind}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
        },
        body: `{"input":{"type":"article","filters":[{"field":"title","value":${literal}}]}}`,
      });
      assert.equal(response.status, 400, await response.clone().text());
      assert.equal((await response.json()).error.code, "invalid-request");
      assert.equal(sent.length, 0);
    }
  }
  for (const kind of ["list", "count"]) {
    for (const value of [
      "a".repeat(1025),
      "文".repeat(1025),
      "😀".repeat(1025),
      "a".repeat(16384),
    ]) {
      const before = sent.length;
      const rejected = await f.call(`/v1/capabilities/sanity/sanity.documents.${kind}`, {
        bearer: f.app.bearer,
        body: { input: { type: "article", filters: [{ field: "title", value }] } },
      });
      assert.equal(rejected.status, 400, await rejected.clone().text());
      assert.equal((await rejected.json()).error.code, "invalid-request");
      assert.equal(sent.length, before);
    }
    for (const value of [
      "",
      "a".repeat(1024),
      "文".repeat(1024),
      "😀".repeat(1024),
      "e\u0301".repeat(512),
    ]) {
      const before = sent.length;
      const accepted = await f.call(`/v1/capabilities/sanity/sanity.documents.${kind}`, {
        bearer: f.app.bearer,
        body: { input: { type: "article", filters: [{ field: "title", value }] } },
      });
      assert.equal(accepted.status, 200, await accepted.clone().text());
      assert.equal(sent.length, before + 1);
      assert.equal(sent.at(-1)!.params.filter0, value);
    }
  }
  for (const kind of ["list", "get", "count"]) {
    for (const value of [1.25, Number.MAX_SAFE_INTEGER, "9007199254740993"]) {
      const response = await f.call(`/v1/capabilities/sanity/sanity.documents.${kind}`, {
        bearer: f.app.bearer,
        body: {
          input: {
            type: "article",
            ...(kind === "get" ? { id: "article123" } : { filters: [{ field: "title", value }] }),
          },
        },
      });
      assert.equal(response.status, 200, await response.clone().text());
      if (kind !== "get") assert.equal(sent.at(-1)!.params.filter0, value);
      const result = (await response.json()).result;
      assert.equal(result.ms, 1.25);
      if (kind === "count") assert.equal(result.count, 1);
      else
        assert.deepEqual(result.documents[0].fields, {
          title: "9007199254740993",
          slug: ["-9007199254740993", 1.25, "9007199254740993"],
        });
    }
  }
  for (const kind of ["list", "get"]) {
    for (const key of ["_id", "_createdAt", "_updatedAt"]) {
      metadataField = key;
      const response = await f.call(`/v1/capabilities/sanity/sanity.documents.${kind}`, {
        bearer: f.app.bearer,
        body: {
          input: {
            type: "article",
            ...(kind === "get" ? { id: "9007199254740993" } : { limit: 1 }),
          },
        },
      });
      assert.equal(response.status, 502, await response.clone().text());
      assert.equal((await response.json()).error.code, "sanity-invalid-response");
    }
  }
});

test("Sanity rejects numeric document metadata while preserving quoted IDs and field integers", async () => {
  for (const index of [0, 1]) {
    const operation = sanityProvider.operations[index]!;
    for (const key of ["_id", "_createdAt", "_updatedAt"]) {
      const raw = JSON.stringify({
        result: [
          {
            _id: "9007199254740993",
            _type: "article",
            fields: { title: "valid" },
            [key]: "numeric-placeholder",
          },
        ],
      }).replace('"numeric-placeholder"', "9007199254740993");
      await assert.rejects(
        operation.run({
          input: operation.input.parse(
            index === 0
              ? { type: "article", limit: 1 }
              : { type: "article", id: "9007199254740993" },
          ),
          options: operation.options.parse(options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              return response(raw);
            },
          },
        }),
        { code: "sanity-invalid-response" },
      );
    }
    const raw =
      '{"result":[{"_id":"9007199254740993","_type":"article","_createdAt":"2026-01-01T00:00:00Z","_updatedAt":"2026-01-02T00:00:00Z","fields":{"title":9007199254740993,"slug":[-9007199254740993,9.007199254740993e15,1.25,"9007199254740993"]}}]}';
    const result = operation.output.parse(
      await operation.run({
        input: operation.input.parse(
          index === 0 ? { type: "article" } : { type: "article", id: "9007199254740993" },
        ),
        options: operation.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response(raw);
          },
        },
      }),
    ) as { documents: { _id: string; _createdAt: string; _updatedAt: string; fields: unknown }[] };
    assert.equal(result.documents[0]!._id, "9007199254740993");
    assert.equal(result.documents[0]!._createdAt, "2026-01-01T00:00:00Z");
    assert.equal(result.documents[0]!._updatedAt, "2026-01-02T00:00:00Z");
    assert.deepEqual(result.documents[0]!.fields, {
      title: "9007199254740993",
      slug: ["-9007199254740993", "9.007199254740993e15", 1.25, "9007199254740993"],
    });
  }
});

test("Sanity projections retain the separate 32768-character string bound", async () => {
  const value = "文".repeat(32768);
  for (const kind of ["list", "get"]) {
    const operation = sanityProvider.operations.find((o) => o.name === `sanity.documents.${kind}`)!;
    const result = operation.output.parse(
      await operation.run({
        input: operation.input.parse({
          type: "article",
          ...(kind === "get" ? { id: doc._id } : {}),
        }),
        options: operation.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response({ result: [{ ...doc, fields: { title: value } }] });
          },
        },
      }),
    ) as { documents: { fields: { title: string } }[] };
    assert.equal(result.documents[0]!.fields.title, value);
  }
});
