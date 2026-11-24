import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import us from "../src/catalog/templates/intercom.json" with { type: "json" };
import au from "../src/catalog/templates/intercom-au.json" with { type: "json" };
import eu from "../src/catalog/templates/intercom-eu.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { intercomProvider } from "../src/extensions/intercom/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const operation = (name: string) => {
  const op = intercomProvider.operations.find((o) => o.name === `intercom.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: { region: "eu" },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
test("Intercom regional templates and explicit reporting inputs install", () => {
  assert.equal(loadCatalog([us, eu, au]).length, 3);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [intercomProvider] }));
  assert.equal(intercomProvider.operations.length, 11);
  for (const op of intercomProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(operation("contacts.list").input.safeParse({ token: "secret" }).success, false);
  assert.equal(
    operation("companies.get").input.safeParse({ company_id: "../contacts" }).success,
    false,
  );
});
test("Intercom pins current 2.18 on EU host and contact projections exclude addresses/custom fields", async () => {
  const result = await run(
    "contacts.list",
    { starting_after: "opaque+/=" },
    {
      data: [
        {
          id: "contact",
          name: "A &amp; B",
          role: "user",
          email: "secret",
          phone: "secret",
          custom_attributes: { api_key: "secret" },
        },
      ],
      total_count: 2,
      pages: { page: 1, next: { page: 2, starting_after: "next" } },
    },
    (r) => {
      assert.equal(r.host, "https://api.eu.intercom.io");
      assert.equal(r.method, "GET");
      assert.equal(r.headers?.find(([k]) => k === "Intercom-Version")?.[1], "2.18");
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.searchParams.get("starting_after"), "opaque+/=");
    },
  );
  assert.equal((result as any).data.pages.next.starting_after, "next");
  assert.equal((result as any).data.data[0].name, "A &amp; B");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("Intercom search is a typed JSON read with bounded filters and native cursor body", async () => {
  const query = {
    operator: "AND",
    value: [
      { field: "state", operator: "=", value: "open" },
      { field: "updated_at", operator: ">", value: 1700000000 },
    ],
  };
  await run(
    "conversations.search",
    { query, pagination: { per_page: 10, starting_after: "cursor" } },
    { conversations: [], pages: { next: null }, total_count: 0 },
    (r) => {
      assert.equal(r.method, "POST");
      assert.equal(r.path, "/conversations/search");
      assert.deepEqual(JSON.parse(String(r.body)), {
        query,
        pagination: { per_page: 10, starting_after: "cursor" },
      });
    },
  );
  assert.equal(
    operation("contacts.search").input.safeParse({
      query: { field: "created_at", operator: "IN", value: [1, 2] },
    }).success,
    false,
  );
  assert.equal(
    operation("contacts.search").input.safeParse({
      query: { field: "id", operator: "IN", value: "id" },
    }).success,
    false,
  );
  assert.equal(
    operation("contacts.search").input.safeParse({
      query: {
        operator: "OR",
        value: Array(16).fill({ field: "role", operator: "=", value: "user" }),
      },
    }).success,
    false,
  );
});
test("Intercom conversation detail pages parts explicitly and strips message content/attachments", async () => {
  const result = await run(
    "conversations.get",
    { conversation_id: "123", page: 2, per_page: 50 },
    {
      id: "123",
      state: "open",
      priority: "urgent",
      statistics: { handling_time: 12, count_conversation_parts: 600 },
      source: { body: "secret", attachments: [{ url: "secret" }] },
      title: "secret",
      contacts: { contacts: [{ id: "contact", email: "secret" }] },
      conversation_parts: {
        conversation_parts: [
          {
            id: "part",
            part_type: "comment",
            body: "secret",
            created_at: 1700000000,
            author: { email: "secret" },
          },
        ],
        total_count: 1,
        pages: { page: 2, next: "https://api.eu.intercom.io/conversations/123?page=3&per_page=50" },
      },
    },
    (r) => assert.match(r.path, /page=2&per_page=50/),
  );
  assert.equal((result as any).data.statistics.count_conversation_parts, 600);
  assert.equal((result as any).data.conversation_parts.total_count, 1);
  assert.deepEqual((result as any).data.conversation_parts.pages.next, { page: 3 });
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("Intercom company pages sanitize links and scroll preserves its expiring opaque context", async () => {
  const result = await run(
    "companies.list",
    { page: 1 },
    {
      data: [
        {
          id: "company",
          company_id: "external",
          user_count: 5,
          monthly_spend: 30,
          custom_attributes: { private: "secret" },
        },
      ],
      pages: { page: 1, next: "https://api.eu.intercom.io/companies?page=2" },
      total_count: 2,
    },
  );
  assert.deepEqual((result as any).data.pages.next, { page: 2 });
  assert.equal((result as any).data.data[0].monthly_spend, undefined);
  assert.deepEqual(
    await run(
      "companies.scroll",
      { scroll_param: "opaque" },
      { data: [], scroll_param: "next", total_count: null, pages: null },
    ),
    { data: { data: [], scroll_param: "next", total_count: null, pages: null } },
  );
  await assert.rejects(
    run(
      "companies.list",
      {},
      { data: [], pages: { next: "https://evil.example/companies?page=2" } },
    ),
    { code: "intercom-invalid-response" },
  );
});
test("Intercom merged identities, rate reset and HTTP permission failures never replay", async (t) => {
  await assert.rejects(
    run("contacts.get", { contact_id: "old" }, {}, undefined, 410, [
      ["Link", "</contacts/new>; rel=canonical"],
    ]),
    { code: "intercom-contact-merged", upstreamStatus: 410 },
  );
  await assert.rejects(run("companies.list", {}, { message: "secret" }, undefined, 403), {
    code: "intercom-http-error",
    upstreamStatus: 403,
  });
  t.mock.method(Date, "now", () => 1700000000000);
  await assert.rejects(
    run("contacts.list", {}, {}, undefined, 429, [["X-RateLimit-Reset", "1700000060"]]),
    { code: "intercom-rate-limited", retryAfterSeconds: 60 },
  );
  await assert.rejects(run("contacts.list", {}, {}, undefined, 429), {
    code: "intercom-rate-limited",
  });
});
