import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { notionApiVersion, notionProvider } from "../src/extensions/notion/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const id = "00000000-0000-4000-8000-000000000001";
const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/notion-integration.json", import.meta.url),
    "utf8",
  ),
);
const validated = validateDefinition(
  { ...template.definition, id: "notion-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(validated.errors, []);
const definition = { ...validated.definition, version: 1, generation: 1 } as ConnectionDefinition;
const extensions = new Extensions({ providerPackages: [notionProvider] });
function operation(name: string) {
  const resolved = extensions.resolve(
    name,
    { contractMajor: 1, enabled: true, options: {} },
    definition,
  );
  assert.ok(resolved.ready, name);
  return resolved.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const listing = { object: "list", results: [], has_more: false, next_cursor: null };
const routes: Record<string, [string, string, string]> = {
  "notion.search": ["POST", "/search", "list"],
  "notion.databases.get": ["GET", `/databases/${id}`, "database"],
  "notion.data-sources.get": ["GET", `/data_sources/${id}`, "data_source"],
  "notion.data-sources.query": ["POST", `/data_sources/${id}/query`, "list"],
  "notion.pages.get": ["GET", `/pages/${id}`, "page"],
  "notion.pages.properties.get": ["GET", `/pages/${id}/properties/title`, "property_item"],
  "notion.blocks.get": ["GET", `/blocks/${id}`, "block"],
  "notion.blocks.children.list": ["GET", `/blocks/${id}/children`, "list"],
  "notion.pages.create": ["POST", "/pages", "page"],
  "notion.pages.update": ["PATCH", `/pages/${id}`, "page"],
  "notion.blocks.children.append": ["PATCH", `/blocks/${id}/children`, "list"],
  "notion.blocks.update": ["PATCH", `/blocks/${id}`, "block"],
};
for (const op of notionProvider.operations) {
  test(`${op.name} resolves with its real template and sends its current-version native request`, async () => {
    const installed = operation(op.name);
    let calls = 0;
    const expected = routes[op.name];
    assert.ok(expected);
    const result = await installed.run({
      input: installed.input.parse(installed.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          assert.equal(request.host, "https://api.notion.com/v1");
          assert.deepEqual([request.method, request.path.split("?")[0]], expected.slice(0, 2));
          assert.equal(
            request.headers?.find(([name]) => name === "Notion-Version")?.[1],
            "2026-03-11",
          );
          assert.equal(
            request.headers?.some(([name]) => /authorization|token/i.test(name)),
            false,
          );
          if (request.method !== "GET") {
            assert.equal(
              request.headers?.find(([name]) => name === "content-type")?.[1],
              "application/json",
            );
            assert.ok(request.body);
          }
          if (op.name === "notion.blocks.update") {
            const body = JSON.parse(String(request.body));
            assert.ok(body.paragraph);
            assert.equal("type" in body, false);
            assert.equal("block_id" in body, false);
          }
          return response(
            expected[2] === "list"
              ? listing
              : { object: expected[2], id, additional_field: "preserved" },
          );
        },
      },
    });
    assert.equal(calls, 1);
    assert.ok(installed.output.safeParse(result).success);
  });
}

test("Notion template uses static Bearer and confines native calls to the v1 API base", () => {
  assert.equal(definition.authentication.method, "static");
  assert.deepEqual(definition.apiHosts, ["https://api.notion.com/v1"]);
  const request = { target: "/pages", headers: [] as [string, string][] };
  placeCredential(request, definition.credentialPlacement, {
    accessToken: "synthetic-notion-token",
  });
  assert.deepEqual(request.headers, [["authorization", "Bearer synthetic-notion-token"]]);
  assert.equal(notionApiVersion, "2026-03-11");
});

test("Notion data source query retains opaque cursor, filter, sort and repeated property selectors", async () => {
  const op = operation("notion.data-sources.query");
  const input = {
    data_source_id: id,
    start_cursor: "opaque/session?+",
    page_size: 12,
    filter: { property: "Status", status: { equals: "Done" } },
    sorts: [{ property: "Due", direction: "ascending" }],
    filter_properties: ["Title", "Status"],
  };
  await op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const query = new URL(req.path, "https://api.notion.com").searchParams;
        assert.deepEqual(query.getAll("filter_properties"), ["Title", "Status"]);
        const body = JSON.parse(String(req.body));
        assert.equal(body.start_cursor, input.start_cursor);
        assert.equal(body.page_size, 12);
        assert.deepEqual(body.filter, input.filter);
        assert.deepEqual(body.sorts, input.sorts);
        assert.equal("data_source_id" in body, false);
        assert.equal("filter_properties" in body, false);
        return response({
          ...listing,
          has_more: true,
          next_cursor: "opaque-next",
          results: [{ object: "page", id }],
        });
      },
    },
  });
});

test("Notion property IDs remain encoded exactly once and list/scalar envelopes are distinct", async () => {
  const op = operation("notion.pages.properties.get");
  for (const result of [listing, { object: "property_item", id: "a%3Ab", type: "title" }]) {
    await op.run({
      input: op.input.parse({
        page_id: id,
        property_id: "a%3Ab",
        start_cursor: "opaque%cursor",
        page_size: 3,
      }),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          assert.ok(req.path.startsWith(`/pages/${id}/properties/a%3Ab?`));
          assert.equal(
            new URL(req.path, "https://api.notion.com").searchParams.get("start_cursor"),
            "opaque%cursor",
          );
          return response(result);
        },
      },
    });
  }
  assert.equal(op.input.safeParse({ page_id: id, property_id: "../escape" }).success, false);
  assert.equal(op.input.safeParse({ page_id: id, property_id: "%2e%2e" }).success, false);
});

test("Notion append uses new position semantics and enforces block/text limits before upstream", async () => {
  const op = operation("notion.blocks.children.append");
  const child = { type: "paragraph", paragraph: { rich_text: [{ text: { content: "Text" } }] } };
  await op.run({
    input: op.input.parse({
      block_id: id,
      children: [child],
      position: { type: "after_block", after_block: { id } },
    }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.deepEqual(JSON.parse(String(req.body)), {
          children: [child],
          position: { type: "after_block", after_block: { id } },
        });
        return response(listing);
      },
    },
  });
  assert.equal(
    op.input.safeParse({ block_id: id, children: Array(101).fill(child) }).success,
    false,
  );
  assert.equal(
    op.input.safeParse({
      block_id: id,
      children: [
        { type: "paragraph", paragraph: { rich_text: [{ text: { content: "x".repeat(2001) } }] } },
      ],
    }).success,
    false,
  );
  assert.equal(op.input.safeParse({ block_id: id, children: [child], after: id }).success, false);
});

for (const [status, body, code] of [
  [
    403,
    { object: "error", code: "restricted_resource", message: "sensitive" },
    "notion-restricted-resource",
  ],
  [
    404,
    { object: "error", code: "object_not_found", message: "sensitive" },
    "notion-object-not-found",
  ],
  [429, { object: "error", code: "rate_limited", message: "sensitive" }, "notion-rate-limited"],
  [302, { message: "sensitive" }, "notion-http-error"],
] as const) {
  test(`Notion ${status} is explicit and safe without retrying`, async () => {
    const op = operation("notion.pages.create");
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(body, status), headers: [["Retry-After", "21"]] };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, code);
        assert.equal(error.retryAfterSeconds, status === 429 ? 21 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("Notion request body cap rejects oversized property writes without a business call", async () => {
  const op = operation("notion.pages.update");
  let calls = 0;
  await assert.rejects(
    op.run({
      input: op.input.parse({
        page_id: id,
        properties: { Text: { rich_text: [{ text: { content: "x".repeat(500001) } }] } },
      }),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({});
        },
      },
    }),
    (error: unknown) =>
      error instanceof ServiceError &&
      error.code === "notion-request-too-large" &&
      error.upstream === "not-sent",
  );
  assert.equal(calls, 0);
});

test("Notion input rejects arbitrary transport, old database-query IDs and legacy trash fields", () => {
  for (const op of notionProvider.operations)
    assert.equal(
      op.input.safeParse({ ...(op.example as object), headers: { authorization: "secret" } })
        .success,
      false,
    );
  assert.equal(
    operation("notion.data-sources.query").input.safeParse({ database_id: id }).success,
    false,
  );
  assert.equal(
    operation("notion.pages.update").input.safeParse({
      page_id: id,
      properties: {},
      archived: true,
    }).success,
    false,
  );
  assert.equal(
    operation("notion.blocks.children.list").input.safeParse({ block_id: id, page_size: 101 })
      .success,
    false,
  );
});
