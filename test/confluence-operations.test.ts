import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import basic from "../src/catalog/templates/confluence-cloud.json" with { type: "json" };
import oauth from "../src/catalog/templates/confluence-cloud-oauth.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { confluenceProvider } from "../src/extensions/confluence/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

const cloudId = "00000000-0000-4000-8000-000000000001";
const prefix = `/ex/confluence/${cloudId}/wiki/api/v2`;
const page = {
  id: "123",
  title: "Finding",
  status: "current",
  spaceId: "456",
  version: { number: 3 },
  ownerId: null,
};
const response = (
  value: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(value)]) });
function operation(name: string) {
  const value = confluenceProvider.operations.find((entry) => entry.name === `confluence.${name}`);
  assert.ok(value, name);
  return value;
}

test("Confluence templates and named contracts use separate least-privilege scopes and scoped Basic or rotating OAuth credentials", () => {
  assert.doesNotThrow(() => loadCatalog([basic, oauth]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [confluenceProvider] }));
  assert.equal(confluenceProvider.operations.length, 13);
  assert.equal(basic.definition.credentialPlacement.kind, "basic");
  assert.deepEqual(oauth.definition.scopes, ["read:page:confluence", "offline_access"]);
  assert.equal(oauth.definition.authentication.tokenRequestFormat, "json");
  for (const method of confluenceProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of ["token", "headers", "url", "host", "cloudId", "authorization"])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
      );
  }
  assert.equal(operation("pages.get").options.safeParse({ cloudId }).success, true);
  assert.equal(operation("pages.get").options.safeParse({ cloudId: "../other" }).success, false);
  assert.equal(operation("pages.get").input.safeParse({ pageId: "123/../other" }).success, false);
  assert.equal(operation("pages.list").input.safeParse({ limit: 251 }).success, false);
});

test("Confluence page listing repeats documented array parameters and returns only a safe opaque cursor", async () => {
  const method = operation("pages.list");
  const input = method.input.parse({
    "space-id": ["456", "789"],
    "body-format": "storage",
    limit: 25,
    cursor: "opaque+current",
  });
  let count = 0;
  const result = await method.run({
    input,
    options: { cloudId },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        count++;
        assert.equal(request.host, "https://api.atlassian.com");
        const url = new URL(request.path, "https://api.atlassian.com");
        assert.equal(url.pathname, `${prefix}/pages`);
        assert.deepEqual(url.searchParams.getAll("space-id"), ["456", "789"]);
        assert.equal(url.searchParams.get("cursor"), "opaque+current");
        return response({
          results: [{ ...page, _links: { webui: "https://foreign.invalid" } }],
          _links: {
            next: "/wiki/api/v2/pages?cursor=next%2Fopaque%2Btoken",
            base: "https://foreign.invalid",
          },
        });
      },
    },
  });
  assert.deepEqual(result, {
    data: { results: [page] },
    pagination: { nextCursor: "next/opaque+token" },
  });
  assert.equal(count, 1);
});

test("Confluence continuation links cannot change host, cloud or operation and are never returned or followed", async () => {
  for (const link of [
    "https://evil.invalid/wiki/api/v2/pages?cursor=secret",
    "https://secret@api.atlassian.com/wiki/api/v2/pages?cursor=x",
    `/ex/confluence/00000000-0000-4000-8000-000000000002/wiki/api/v2/pages?cursor=x`,
    "/wiki/api/v2/spaces?cursor=x",
  ]) {
    const method = operation("pages.list");
    const result = await method.run({
      input: {},
      options: { cloudId },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ results: [page], _links: { next: link } });
        },
      },
    });
    assert.deepEqual(result, { data: { results: [page] }, pagination: {} });
  }
});

test("Confluence CQL remains v1 search with native cursor while content transport links are removed", async () => {
  const method = operation("search.cql");
  const result = await method.run({
    input: method.input.parse({ cql: 'type=page AND title~"Finding"', limit: 20 }),
    options: { cloudId },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        const url = new URL(request.path, "https://api.atlassian.com");
        assert.equal(url.pathname, `/ex/confluence/${cloudId}/wiki/rest/api/search`);
        assert.equal(url.searchParams.get("cql"), 'type=page AND title~"Finding"');
        return response({
          results: [
            {
              title: "Finding",
              url: "https://foreign.invalid",
              content: { id: "123", type: "page", title: "Finding", _links: { self: "foreign" } },
            },
          ],
          totalSize: 1,
          _links: { next: "/rest/api/search?cursor=opaque-next&cql=ignored" },
        });
      },
    },
  });
  assert.deepEqual(result, {
    data: {
      results: [{ title: "Finding", content: { id: "123", type: "page", title: "Finding" } }],
      totalSize: 1,
    },
    pagination: { nextCursor: "opaque-next" },
  });
});

test("Confluence metadata reads retain body representations and JSON properties without returning transport links", async () => {
  const adf = JSON.stringify({ type: "doc", version: 1, content: [] });
  for (const [name, input, route, raw, expected] of [
    [
      "spaces.get",
      { spaceId: "456" },
      "/spaces/456",
      { id: "456", key: "DOC", name: "Docs", _links: { webui: "foreign" } },
      { id: "456", key: "DOC", name: "Docs" },
    ],
    [
      "blogposts.get",
      { blogPostId: "123", "body-format": "atlas_doc_format" },
      "/blogposts/123?body-format=atlas_doc_format",
      { ...page, body: { atlas_doc_format: { representation: "atlas_doc_format", value: adf } } },
      { ...page, body: { atlas_doc_format: { representation: "atlas_doc_format", value: adf } } },
    ],
    [
      "labels.list",
      { contentType: "pages", contentId: "123" },
      "/pages/123/labels",
      { results: [{ id: "9", name: "reviewed", prefix: "global" }] },
      { results: [{ id: "9", name: "reviewed", prefix: "global" }] },
    ],
    [
      "properties.get",
      { contentType: "pages", contentId: "123", propertyId: "9" },
      "/pages/123/properties/9",
      {
        id: "9",
        key: "app-state",
        value: { complete: false, rows: [1, 2] },
        version: { number: 2 },
      },
      {
        id: "9",
        key: "app-state",
        value: { complete: false, rows: [1, 2] },
        version: { number: 2 },
      },
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input: method.input.parse(input),
        options: { cloudId },
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.path, `${prefix}${route}`);
            return response(raw);
          },
        },
      }),
      { data: expected, pagination: {} },
    );
  }
});

test("Confluence page writes preserve storage or serialized ADF and use fresh expected version without overwrite", async () => {
  const body = {
    representation: "atlas_doc_format",
    value: JSON.stringify({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Finding" }] }],
    }),
  };
  const create = operation("pages.create");
  await create.run({
    input: create.input.parse({ spaceId: "456", parentId: "789", title: "Finding", body }),
    options: { cloudId },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.method, "POST");
        assert.equal(request.path, `${prefix}/pages`);
        assert.deepEqual(JSON.parse(String(request.body)), {
          spaceId: "456",
          parentId: "789",
          title: "Finding",
          body,
          status: "current",
        });
        return response(page, 201);
      },
    },
  });
  const update = operation("pages.update");
  const calls: string[] = [];
  const result = await update.run({
    input: update.input.parse({
      pageId: "123",
      expectedVersion: 3,
      title: "Updated",
      body,
      versionMessage: "Review",
    }),
    options: { cloudId },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls.push(request.method);
        assert.equal(request.path, `${prefix}/pages/123`);
        if (request.method === "GET") return response(page);
        assert.deepEqual(JSON.parse(String(request.body)), {
          id: "123",
          status: "current",
          title: "Updated",
          body,
          version: { number: 4, message: "Review" },
        });
        return response({ ...page, title: "Updated", version: { number: 4 } });
      },
    },
  });
  assert.deepEqual(calls, ["GET", "PUT"]);
  assert.equal((result as { data: { version: { number: number } } }).data.version.number, 4);
  assert.equal(
    update.input.safeParse({
      pageId: "123",
      expectedVersion: 3,
      title: "Invalid",
      body: { representation: "atlas_doc_format", value: "not-json" },
    }).success,
    false,
  );
});

test("Confluence stale, trashed and concurrent updates preserve conflicts and never retry mutations", async () => {
  const method = operation("pages.update");
  for (const [current, concurrent, expectedCalls] of [
    [{ ...page, version: { number: 4 } }, false, ["GET"]],
    [{ ...page, status: "trashed" }, false, ["GET"]],
    [page, true, ["GET", "PUT"]],
  ] as const) {
    const calls: string[] = [];
    await assert.rejects(
      method.run({
        input: method.input.parse(method.example),
        options: { cloudId },
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            calls.push(request.method);
            if (request.method === "GET") return response(current);
            assert.equal(concurrent, true);
            return response({ message: "private content" }, 409);
          },
        },
      }),
      { code: "confluence-version-conflict", status: 409 },
    );
    assert.deepEqual(calls, expectedCalls);
  }
});

test("Confluence site discovery and failures keep credentials and diagnostic bodies out of results", async () => {
  const sites = operation("sites.list");
  assert.deepEqual(
    await sites.run({
      input: {},
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.path, "/oauth/token/accessible-resources");
          return response([
            {
              id: cloudId,
              name: "Docs",
              scopes: ["read:page:confluence"],
              url: "https://foreign.invalid",
            },
          ]);
        },
      },
    }),
    [{ id: cloudId, name: "Docs", scopes: ["read:page:confluence"] }],
  );
  for (const status of [401, 403, 404, 429, 500]) {
    let count = 0;
    await assert.rejects(
      operation("pages.create").run({
        input: operation("pages.create").example,
        options: { cloudId },
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return response({ message: "private secret" }, status, [["Retry-After", "13"]]);
          },
        },
      }),
      (error: unknown) => {
        assert.equal(
          (error as { code: string }).code,
          status === 429 ? "confluence-rate-limited" : "confluence-http-error",
        );
        assert.doesNotMatch((error as Error).message, /private|secret/);
        if (status === 429)
          assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 13);
        return true;
      },
    );
    assert.equal(count, 1);
  }
});
