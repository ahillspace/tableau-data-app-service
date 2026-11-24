import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/freshdesk.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { OutgoingRequest } from "../src/connections/types.ts";
import { freshdeskProvider } from "../src/extensions/freshdesk/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const operation = (name: string) =>
  freshdeskProvider.operations.find((o) => o.name === `freshdesk.${name}`)!;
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
  try {
    return await op.run({
      input: op.input.parse(input),
      options: op.options.parse({ subdomain: "example" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls++;
          inspect?.(r);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const updated_since = "2026-11-01T00:00:00Z";
test("Freshdesk template/discovery and sealed API-key Basic wire format", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [freshdeskProvider] });
  assert.equal(freshdeskProvider.operations.length, 7);
  for (const op of freshdeskProvider.operations) op.input.parse(op.example);
  const request = {
    method: "GET",
    target: "/api/v2/tickets",
    headers: [],
  } as unknown as OutgoingRequest;
  placeCredential(
    request,
    { kind: "basic" },
    { input: { kind: "basic", username: "synthetic-key", password: "X" } },
  );
  assert.deepEqual(request.headers, [
    ["authorization", `Basic ${Buffer.from("synthetic-key:X").toString("base64")}`],
  ]);
});
test("ticket list uses explicit update window and opt-in stats, projecting support metrics only", async () => {
  assert.deepEqual(
    await run(
      "tickets.list",
      { updated_since, includeStats: true, company_id: 9 },
      [
        {
          id: 1,
          subject: "Issue",
          status: 2,
          priority: 3,
          group_id: 4,
          requester_id: 5,
          stats: { first_responded_at: updated_since, closed_at: null, resolved_at: null },
          description: "private",
          cc_emails: ["private"],
          attachments: [{ attachment_url: "secret" }],
          custom_fields: { private: "x" },
        },
      ],
      (r) => {
        assert.equal(r.host, "https://example.freshdesk.com/api/v2");
        assert.equal(r.method, "GET");
        const q = new URL(r.path, "https://example.freshdesk.com").searchParams;
        assert.equal(q.get("updated_since"), updated_since);
        assert.equal(q.get("order_by"), "updated_at");
        assert.equal(q.get("order_type"), "asc");
        assert.equal(q.get("include"), "stats");
        assert.equal(q.get("company_id"), "9");
      },
    ),
    {
      items: [
        {
          id: 1,
          subject: "Issue",
          status: 2,
          priority: 3,
          group_id: 4,
          requester_id: 5,
          stats: { first_responded_at: updated_since, closed_at: null, resolved_at: null },
        },
      ],
      pagination: { nextPage: null, limitReached: false },
    },
  );
});
test("ticket/company/group single reads and metadata contracts use documented routes", async () => {
  for (const [name, record, path] of [
    ["tickets", { id: 1, status: 2 }, "/tickets/1"],
    [
      "groups",
      { id: 1, name: "Support", agent_ids: [2], type: "support_agent_group" },
      "/admin/groups/1",
    ],
    ["companies", { id: 1, name: "Customer", account_tier: "Premium" }, "/companies/1"],
  ] as const)
    assert.deepEqual(
      await run(
        `${name}.get`,
        { id: 1 },
        { ...record, note: "private", description: "private", domains: ["private"] },
        (r) => assert.equal(r.path, path),
      ),
      { data: record },
    );
  for (const [name, record, path] of [
    ["groups", { id: 1, name: "Support" }, "/admin/groups"],
    ["companies", { id: 1, name: "Customer" }, "/companies"],
  ] as const)
    assert.deepEqual(
      await run(`${name}.list`, {}, [record], (r) => assert.ok(r.path.startsWith(path + "?"))),
      { items: [record], pagination: { nextPage: null, limitReached: false } },
    );
  assert.deepEqual(
    await run(
      "ticket-fields.list",
      {},
      [
        {
          id: 1,
          name: "status",
          label: "Status",
          type: "default_status",
          choices: { Open: 2, Resolved: 4 },
          description: "omit",
        },
      ],
      (r) => assert.equal(r.path, "/ticket_fields"),
    ),
    {
      items: [
        {
          id: 1,
          name: "status",
          label: "Status",
          type: "default_status",
          choices: { Open: 2, Resolved: 4 },
        },
      ],
      pagination: { nextPage: null, limitReached: false },
    },
  );
});
test("same-tenant next-page links retain filters and caps expose possible truncation", async () => {
  const link = '<https://example.freshdesk.com/api/v2/tickets?page=2&per_page=30>;rel="next"';
  assert.deepEqual(
    await run("tickets.list", { updated_since }, [], undefined, 200, [["Link", link]]),
    { items: [], pagination: { nextPage: 2, limitReached: false } },
  );
  assert.deepEqual(
    await run(
      "tickets.list",
      { updated_since, page: 300, per_page: 1 },
      [{ id: 1 }],
      undefined,
      200,
      [["Link", '<https://example.freshdesk.com/api/v2/tickets?page=301&per_page=1>; rel="next"']],
    ),
    { items: [{ id: 1 }], pagination: { nextPage: null, limitReached: true } },
  );
  assert.deepEqual(
    await run("tickets.list", { updated_since, page: 300, per_page: 1 }, [{ id: 1 }]),
    { items: [{ id: 1 }], pagination: { nextPage: null, limitReached: true } },
  );
  for (const url of [
    "https://evil.freshdesk.com/api/v2/tickets?page=2",
    "https://example.freshdesk.com/api/v2/companies?page=2",
    "https://example.freshdesk.com/api/v2/tickets?page=3",
    "https://example.freshdesk.com/api/v2/tickets?page=2&api_key=secret",
    "https://example.freshdesk.com/api/v2/tickets?page=2&order_type=desc",
  ])
    await assert.rejects(
      run("tickets.list", { updated_since }, [], undefined, 200, [
        ["Link", `<${url}>; rel="next"`],
      ]),
      { code: "freshdesk-invalid-response" },
    );
});
test("throttle/permission/envelope failures do not replay or reveal diagnostics", async () => {
  await assert.rejects(
    run("tickets.list", { updated_since }, "ignored", undefined, 429, [["Retry-After", "24"]]),
    { code: "freshdesk-rate-limited", retryAfterSeconds: 24 },
  );
  await assert.rejects(run("groups.list", {}, { message: "private" }, undefined, 403), {
    code: "freshdesk-http-error",
    upstreamStatus: 403,
  });
  await assert.rejects(run("tickets.list", { updated_since }, { tickets: [] }), {
    code: "freshdesk-invalid-response",
  });
});
test("caller cannot route tenants or request communication content; ticket window is required", () => {
  const op = operation("tickets.list");
  for (const input of [
    {},
    { updated_since, page: 301 },
    { updated_since, include: "requester" },
    { updated_since, subdomain: "other" },
    { updated_since, url: "https://evil.test" },
  ])
    assert.equal(op.input.safeParse(input).success, false);
  for (const subdomain of ["other.freshdesk.com", "x@evil", "example/else", "a.b"])
    assert.equal(op.options.safeParse({ subdomain }).success, false);
});
