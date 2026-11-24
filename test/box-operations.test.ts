import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/box.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens } from "../src/connections/protocol.ts";
import { boxProvider } from "../src/extensions/box/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

const response = (
  value: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(value)]) });
function operation(name: string) {
  const value = boxProvider.operations.find((entry) => entry.name === `box.${name}`);
  assert.ok(value, name);
  return value;
}
const file = {
  id: "123",
  type: "file",
  name: "Report.pdf",
  size: 120,
  file_version: { id: "456", type: "file_version", sha1: "abc" },
};

test("Box template and named operations use scoped OAuth and map single-use replacement refresh tokens", () => {
  const catalog = loadCatalog([template]);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [boxProvider] }));
  assert.equal(boxProvider.operations.length, 12);
  assert.deepEqual(template.definition.scopes, ["root_readonly"]);
  assert.deepEqual(template.definition.apiHosts, ["https://api.box.com/2.0"]);
  const auth = catalog[0]?.definition.authentication;
  assert.equal(auth?.method, "authorization_code");
  if (auth?.method !== "authorization_code") throw new Error("Expected OAuth");
  assert.equal(auth.authorizationEndpoint, "https://account.box.com/api/oauth2/authorize");
  assert.equal(auth.tokenEndpoint, "https://api.box.com/oauth2/token");
  assert.equal(auth.clientAuthentication.method, "client_secret_post");
  const read = readTokens(
    auth.response,
    {
      status: 200,
      body: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-new-refresh",
        expires_in: 3600,
      },
    },
    new Date("2026-01-01T00:00:00Z"),
  );
  assert.equal(read.kind, "ok");
  if (read.kind === "ok")
    assert.deepEqual(read.credential, {
      accessToken: "synthetic-access",
      refreshToken: "synthetic-new-refresh",
      expiresAt: "2026-01-01T01:00:00.000Z",
    });
  assert.deepEqual(
    readTokens(auth.response, { status: 400, body: { error: "invalid_grant" } }, new Date()),
    { kind: "error", definitive: true, rejectsGrant: true },
  );
  for (const method of boxProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of [
      "access_token",
      "headers",
      "host",
      "url",
      "boxapi",
      "shared_link",
      "as_user",
      "fields",
    ])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
      );
  }
  assert.equal(
    operation("folders.items").input.safeParse({ folder_id: "0", sort: "name" }).success,
    false,
  );
  assert.equal(operation("folders.get").input.safeParse({ folder_id: "../users" }).success, false);
});

test("Box marker folder pages fix the origin and mode and strip preauthenticated links and collaborator addresses", async () => {
  const method = operation("folders.items");
  let calls = 0;
  const result = await method.run({
    input: method.input.parse({ folder_id: "0", marker: "opaque+/marker", limit: 100 }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.host, "https://api.box.com/2.0");
        assert.equal(request.method, "GET");
        const url = new URL(request.path, "https://api.box.com");
        assert.equal(url.pathname, "/folders/0/items");
        assert.equal(url.searchParams.get("usemarker"), "true");
        assert.equal(url.searchParams.get("marker"), "opaque+/marker");
        assert.equal(url.searchParams.has("offset"), false);
        return response({
          entries: [
            {
              ...file,
              access_token: "hidden",
              shared_link: { url: "hidden", download_url: "hidden" },
              expiring_embed_link: { access_token: "hidden", url: "hidden" },
              owned_by: { id: "9", type: "user", name: "Owner", login: "hidden", email: "hidden" },
            },
          ],
          next_marker: "next+opaque",
          limit: 100,
          total_count: 999,
          download_url: "hidden",
        });
      },
    },
  });
  assert.deepEqual(result, {
    data: {
      entries: [{ ...file, owned_by: { id: "9", type: "user", name: "Owner" } }],
      next_marker: "next+opaque",
      limit: 100,
    },
    pagination: { nextMarker: "next+opaque" },
  });
  assert.equal(JSON.stringify(result).includes("hidden"), false);
  assert.equal(calls, 1);
});

test("Box offset continuation uses returned page limit rather than row count and reports the local ceiling", async () => {
  const method = operation("files.versions");
  for (const [offset, limit, total_count, expected] of [
    [0, 100, 1000, { nextOffset: 100 }],
    [9900, 100, 20000, { offsetLimitReached: true }],
    [0, 100, 1, {}],
  ] as const) {
    const result = await method.run({
      input: { file_id: "123", offset, limit },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({
            entries: [{ id: "456", type: "file_version", size: 120 }],
            offset,
            limit,
            total_count,
          });
        },
      },
    });
    assert.deepEqual((result as { pagination: unknown }).pagination, expected);
  }
  assert.equal(method.input.safeParse({ file_id: "123", offset: 10000 }).success, false);
  assert.equal(
    operation("search.query").input.safeParse({ query: "report", limit: 201 }).success,
    false,
  );
  assert.equal(
    operation("folders.items").input.safeParse({ folder_id: "0", offset: 10 }).success,
    false,
  );
});

test("Box search uses documented comma filters and preserves explicit enterprise scope without widening credentials", async () => {
  const method = operation("search.query");
  const input = method.input.parse({
    query: '"Quarterly report"',
    scope: "enterprise_content",
    ancestor_folder_ids: ["123", "456"],
    file_extensions: ["pdf", "docx"],
    content_types: ["name", "description"],
    created_at_range: ["2026-01-01T00:00:00Z", ""],
    sort: "modified_at",
    direction: "ASC",
    limit: 100,
    offset: 0,
  });
  const result = await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        const url = new URL(request.path, "https://api.box.com");
        assert.equal(url.pathname, "/search");
        assert.equal(url.searchParams.get("query"), '"Quarterly report"');
        assert.equal(url.searchParams.get("scope"), "enterprise_content");
        assert.equal(url.searchParams.get("ancestor_folder_ids"), "123,456");
        assert.equal(url.searchParams.get("content_types"), "name,description");
        assert.equal(url.searchParams.get("created_at_range"), "2026-01-01T00:00:00Z,");
        assert.equal(
          request.headers?.some(([key]) => /as-user|boxapi/i.test(key)),
          false,
        );
        return response({ entries: [file], total_count: 1, offset: 0, limit: 100 });
      },
    },
  });
  assert.deepEqual(result, {
    data: { entries: [file], total_count: 1, offset: 0, limit: 100 },
    pagination: {},
  });
});

test("Box user, root folder, template, collection and comment projections omit addresses and transport URLs", async () => {
  for (const [name, input, path, raw, expected] of [
    [
      "users.me",
      {},
      "/users/me",
      {
        id: "9",
        type: "user",
        name: "Owner",
        login: "hidden",
        address: "hidden",
        enterprise: { id: "10", name: "Org", type: "enterprise", token: "hidden" },
      },
      {
        id: "9",
        type: "user",
        name: "Owner",
        enterprise: { id: "10", name: "Org", type: "enterprise" },
      },
    ],
    [
      "folders.get",
      { folder_id: "0" },
      "/folders/0",
      {
        id: "0",
        type: "folder",
        name: "All Files",
        upload_email: { access: "hidden" },
        item_collection: { entries: [file] },
      },
      { id: "0", type: "folder", name: "All Files" },
    ],
    [
      "files.version",
      { file_id: "123", version_id: "456" },
      "/files/123/versions/456",
      { id: "456", type: "file_version", name: "Report.pdf", download_url: "hidden" },
      { id: "456", type: "file_version", name: "Report.pdf" },
    ],
    [
      "metadata-templates.get",
      { scope: "enterprise", template_key: "reportState" },
      "/metadata_templates/enterprise/reportState/schema",
      {
        id: "uuid",
        type: "metadata_template",
        scope: "enterprise_10",
        templateKey: "reportState",
        fields: [{ key: "state", type: "enum", options: [{ key: "reviewed" }] }],
      },
      {
        id: "uuid",
        type: "metadata_template",
        scope: "enterprise_10",
        templateKey: "reportState",
        fields: [{ key: "state", type: "enum", options: [{ key: "reviewed" }] }],
      },
    ],
    [
      "collections.list",
      {},
      "/collections",
      {
        entries: [
          {
            id: "10",
            type: "collection",
            name: "Favorites",
            collection_type: "favorites",
            url: "hidden",
          },
        ],
        offset: 0,
        limit: 100,
        total_count: 1,
      },
      {
        entries: [
          { id: "10", type: "collection", name: "Favorites", collection_type: "favorites" },
        ],
        offset: 0,
        limit: 100,
        total_count: 1,
      },
    ],
    [
      "comments.list",
      { file_id: "123" },
      "/files/123/comments",
      {
        entries: [
          {
            id: "11",
            type: "comment",
            message: "Reviewed",
            created_by: { id: "9", name: "Author", login: "hidden" },
          },
        ],
        offset: 0,
        limit: 100,
        total_count: 1,
      },
      {
        entries: [
          {
            id: "11",
            type: "comment",
            message: "Reviewed",
            created_by: { id: "9", name: "Author" },
          },
        ],
        offset: 0,
        limit: 100,
        total_count: 1,
      },
    ],
  ] as const) {
    const method = operation(name);
    const result = await method.run({
      input: method.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(new URL(request.path, "https://api.box.com").pathname, path);
          return response(raw);
        },
      },
    });
    assert.deepEqual(result, { data: expected, pagination: {} });
    assert.equal(JSON.stringify(result).includes("hidden"), false);
  }
});

test("Box expired authentication, invalid paging and rate limits stay distinct without request replay or raw diagnostics", async () => {
  const method = operation("folders.items");
  for (const [status, expected] of [
    [401, "box-authentication-required"],
    [400, "box-http-error"],
    [403, "box-http-error"],
    [429, "box-rate-limited"],
    [500, "box-http-error"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      method.run({
        input: { folder_id: "0" },
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ code: "secret", message: "hidden token" }, status, [
              ["Retry-After", "14"],
            ]);
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, expected);
        assert.doesNotMatch((error as Error).message, /hidden|secret/);
        if (status === 429)
          assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 14);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    method.run({
      input: { folder_id: "0" },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ unexpected: true });
        },
      },
    }),
    { code: "box-invalid-response" },
  );
});
