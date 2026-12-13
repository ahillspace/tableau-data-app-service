import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { zendeskProvider } from "../src/extensions/zendesk/operations.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const template = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
  );
const op = (name: string) => {
  const result = zendeskProvider.operations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
};
const options = { tenantOrigin: "https://fixture.zendesk.com" };
const ticket = { id: 123, subject: "Report", status: "open", updated_at: "2026-01-01T00:00:00Z" };
const meta = { has_more: false, after_cursor: null };
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  onRequest?: (request: ProviderRequest) => void,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        onRequest?.(request);
        return response(value, name === "zendesk.tickets.create" ? 201 : 200);
      },
    },
  });
}

test("Zendesk templates use exact reserved tenant setup and supported Basic/OAuth credential contracts", () => {
  for (const name of ["zendesk-token", "zendesk-oauth"]) {
    const definition = template(name).definition;
    assert.ok(definitionTemplateSchema.safeParse(definition).success);
    assert.deepEqual(definition.apiHosts, ["https://zendesk.invalid"]);
  }
  new Extensions({ providerPackages: [zendeskProvider] });
  const outgoing = { target: "/api/v2/tickets.json", headers: [] as [string, string][] };
  placeCredential(
    outgoing,
    { kind: "basic" },
    { input: { kind: "basic", username: "agent@example.com/token", password: "synthetic-token" } },
  );
  assert.deepEqual(outgoing.headers, [
    [
      "authorization",
      `Basic ${Buffer.from("agent@example.com/token:synthetic-token").toString("base64")}`,
    ],
  ]);
  for (const tenantOrigin of [
    "https://evil.example.com",
    "https://fixture.zendesk.com.evil.example.com",
    "https://fixture.zendesk.com/",
    "https://user@fixture.zendesk.com",
    "https://*.zendesk.com",
  ])
    assert.equal(op("zendesk.tickets.get").options.safeParse({ tenantOrigin }).success, false);
  assert.equal(
    op("zendesk.tickets.create").input.safeParse({
      ticket: { subject: "Review", comment: { body: "Private?" } },
    }).success,
    false,
  );
  assert.equal(
    op("zendesk.tickets.update").input.safeParse({ ticketId: 123, ticket: { subject: "Review" } })
      .success,
    false,
  );
});

test("Zendesk report reads capture fixed endpoints and scalar cursors without following links", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (request: ProviderRequest) => requests.push(request);
  assert.deepEqual(
    await invoke(
      "zendesk.tickets.list",
      { after: "opaque+/=" },
      { tickets: [ticket], meta, links: { next: "https://evil.example.com/never" } },
      capture,
    ),
    { tickets: [ticket], meta },
  );
  await invoke("zendesk.tickets.get", { ticketId: 123 }, { ticket }, capture);
  assert.deepEqual(
    await invoke(
      "zendesk.tickets.comments",
      { ticketId: 123 },
      {
        comments: [
          {
            id: 1,
            public: false,
            author_id: 2,
            created_at: "2026-01-01T00:00:00Z",
            body: "Internal",
            recording_url: "https://external.example.com/never",
            attachments: [
              { id: 3, file_name: "report.txt", content_url: "https://external.example.com/never" },
            ],
          },
        ],
        meta,
      },
      capture,
    ),
    {
      comments: [
        {
          id: 1,
          public: false,
          author_id: 2,
          created_at: "2026-01-01T00:00:00Z",
          body: "Internal",
          attachments: [{ id: 3, file_name: "report.txt" }],
        },
      ],
      meta,
    },
  );
  await invoke(
    "zendesk.users.list",
    {},
    { users: [{ id: 2, name: "Agent", role: "agent" }], meta },
    capture,
  );
  await invoke("zendesk.users.get", { userId: 2 }, { user: { id: 2, name: "Agent" } }, capture);
  await invoke(
    "zendesk.organizations.list",
    {},
    { organizations: [{ id: 3, name: "Example" }], meta },
    capture,
  );
  await invoke(
    "zendesk.organizations.get",
    { organizationId: 3 },
    { organization: { id: 3, name: "Example" } },
    capture,
  );
  await invoke(
    "zendesk.ticket-fields.list",
    {},
    { ticket_fields: [{ id: 4, title: "Region", type: "text" }], meta },
    capture,
  );
  assert.ok(
    requests.every((request) => request.host === options.tenantOrigin && request.method === "GET"),
  );
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      "/api/v2/tickets.json?page%5Bsize%5D=100&page%5Bafter%5D=opaque%2B%2F%3D&sort=id",
      "/api/v2/tickets/123.json",
      "/api/v2/tickets/123/comments.json?page%5Bsize%5D=100",
      "/api/v2/users.json?page%5Bsize%5D=100&include_boundary_indicators=true",
      "/api/v2/users/2.json",
      "/api/v2/organizations.json?page%5Bsize%5D=100&include_boundary_indicators=true",
      "/api/v2/organizations/3.json",
      "/api/v2/ticket_fields.json?page%5Bsize%5D=100&include_boundary_indicators=true",
    ],
  );
});

test("Zendesk incremental export preserves terminal after_cursor and never combines start_time with cursor", async () => {
  const requests: ProviderRequest[] = [];
  const first = {
    tickets: [ticket],
    after_cursor: "opaque+/=",
    end_of_stream: false,
    after_url: "https://evil.example.com/never",
  };
  assert.deepEqual(
    await invoke("zendesk.tickets.incremental", { start_time: 1577836800 }, first, (request) =>
      requests.push(request),
    ),
    { tickets: [ticket], after_cursor: "opaque+/=", end_of_stream: false },
  );
  assert.deepEqual(
    await invoke(
      "zendesk.tickets.incremental",
      { cursor: "opaque+/=" },
      { tickets: [], after_cursor: "checkpoint", end_of_stream: true },
      (request) => requests.push(request),
    ),
    { tickets: [], after_cursor: "checkpoint", end_of_stream: true },
  );
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      "/api/v2/incremental/tickets/cursor.json?start_time=1577836800&per_page=100&support_type_scope=all",
      "/api/v2/incremental/tickets/cursor.json?cursor=opaque%2B%2F%3D&per_page=100&support_type_scope=all",
    ],
  );
  assert.equal(
    op("zendesk.tickets.incremental").input.safeParse({ start_time: 1, cursor: "both" }).success,
    false,
  );
  let calls = 0;
  await assert.rejects(
    invoke(
      "zendesk.tickets.incremental",
      { start_time: Math.floor(Date.now() / 1000) },
      {},
      () => calls++,
    ),
    { code: "invalid-input" },
  );
  assert.equal(calls, 0);
});

test("Zendesk search bounds its own pages and does not follow provider pagination URLs", async () => {
  let path = "";
  assert.deepEqual(
    await invoke(
      "zendesk.search",
      { query: "type:ticket status:open", page: 1, per_page: 100 },
      {
        results: [{ id: 123, result_type: "ticket" }],
        count: 5000,
        next_page: "https://evil.example.com/never",
      },
      (request) => {
        path = request.path;
      },
    ),
    {
      results: [{ id: 123, result_type: "ticket" }],
      count: 5000,
      nextPage: 2,
      limit_reached: true,
    },
  );
  assert.equal(path, "/api/v2/search.json?query=type%3Aticket+status%3Aopen&page=1&per_page=100");
  assert.deepEqual(
    await invoke(
      "zendesk.search",
      { query: "type:ticket", page: 10, per_page: 100 },
      { results: [], count: 5000, next_page: "https://evil.example.com/never" },
    ),
    { results: [], count: 5000, nextPage: null, limit_reached: true },
  );
  assert.equal(
    op("zendesk.search").input.safeParse({ query: "type:ticket", page: 11, per_page: 100 }).success,
    false,
  );
});

test("Zendesk explicit writes preserve confirmed tickets, require comment visibility and never retry conflicts", async () => {
  let createRequest: ProviderRequest | undefined;
  assert.deepEqual(
    await invoke(
      "zendesk.tickets.create",
      { ticket: { subject: "Report", comment: { body: "Internal", public: false } } },
      { ticket, audit: { id: 456, ticket_id: 123 } },
      (request) => {
        createRequest = request;
      },
    ),
    { ticket, audit: { id: 456, ticket_id: 123 } },
  );
  assert.equal(createRequest?.method, "POST");
  assert.deepEqual(JSON.parse(String(createRequest?.body)), {
    ticket: { subject: "Report", comment: { body: "Internal", public: false } },
  });
  const confirmed = { ...ticket, updated_at: "2026-01-01T00:01:00Z" };
  assert.deepEqual(
    await invoke(
      "zendesk.tickets.update",
      { ticketId: 123, updated_stamp: ticket.updated_at, ticket: { subject: "Report reviewed" } },
      { ticket: confirmed },
    ),
    { ticket: confirmed },
  );
  const operation = op("zendesk.tickets.update");
  const input = operation.input.parse({
    ticketId: 123,
    updated_stamp: ticket.updated_at,
    ticket: { comment: { body: "Reviewed", public: false } },
  });
  let calls = 0;
  await assert.rejects(
    operation.run({
      input,
      options,
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          assert.equal(request.method, "PUT");
          assert.equal(request.path, "/api/v2/tickets/123.json");
          assert.deepEqual(JSON.parse(String(request.body)), {
            ticket: {
              comment: { body: "Reviewed", public: false },
              updated_stamp: ticket.updated_at,
              safe_update: true,
            },
          });
          return response({ error: "UpdateConflict", description: "private" }, 409);
        },
      },
    }),
    { code: "zendesk-update-conflict" },
  );
  assert.equal(calls, 1);
});

test("Zendesk HTTP failures and malformed results make one request without retries", async () => {
  for (const [status, value, code] of [
    [200, { ticket: {} }, "provider-invalid-response"],
    [403, { error: "Forbidden", description: "private" }, "provider-http-error"],
    [429, { error: "TooManyRequests" }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      op("zendesk.tickets.get").run({
        input: { ticketId: 123 },
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(value, status), headers: [["Retry-After", "4"]] };
          },
        },
      }),
      { code },
    );
    assert.equal(calls, 1);
  }
});

test("Zendesk confidential PKCE exchange and rotating refresh use the exact tenant JSON endpoint", async () => {
  const parsed = definitionTemplateSchema.parse(template("zendesk-oauth").definition);
  assert.ok(parsed.authentication?.method === "authorization_code");
  const definition = {
    ...parsed,
    authentication: {
      ...parsed.authentication,
      tokenEndpoint: options.tenantOrigin + "/oauth/tokens",
      authorizationEndpoint: options.tenantOrigin + "/oauth/authorizations/new",
    },
  } as ConnectionDefinition;
  let calls = 0;
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), options.tenantOrigin + "/oauth/tokens");
      assert.ok(
        request.headers.some(
          ([name, value]) => name === "content-type" && value === "application/json",
        ),
      );
      const body = JSON.parse(request.body);
      assert.equal(body.client_id, "YOUR_ZENDESK_OAUTH_CLIENT_ID");
      assert.equal(body.client_secret, "synthetic-secret");
      if (calls === 1) assert.equal(body.code_verifier, "fixture-verifier");
      else assert.equal(body.refresh_token, "fixture-refresh");
      return response(
        {
          access_token: "fixture-access",
          refresh_token: "fixture-replacement",
          expires_in: 3600,
          scope: "read",
        },
        201,
      );
    },
  } as unknown as Outbound;
  const now = new Date("2026-11-24T00:00:00Z");
  for (const [refresh, parameters] of [
    [
      false,
      {
        grant_type: "authorization_code",
        code: "fixture-code",
        code_verifier: "fixture-verifier",
        redirect_uri: "https://service.test/v1/oauth/callback",
      },
    ],
    [true, { grant_type: "refresh_token", refresh_token: "fixture-refresh" }],
  ] as const) {
    const result = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "synthetic-secret" },
      parameters,
      refresh,
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    const read = readTokens(definition.authentication.response, result, now);
    assert.equal(read.kind, "ok");
    if (read.kind === "ok") {
      assert.equal(read.credential.refreshToken, "fixture-replacement");
      assert.equal(read.credential.expiresAt, "2026-11-24T01:00:00.000Z");
    }
  }
  assert.equal(calls, 2);
});

test("Zendesk search retrieves boundary rows using native requests wholly within its window", async () => {
  for (const count of [995, 1000, 1005]) {
    const rows: unknown[] = [];
    let page: number | null = 1;
    const operation = op("zendesk.search");
    while (page !== null) {
      const result = (await operation.run({
        input: operation.input.parse({ query: "type:ticket", page, per_page: 99 }),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            const query = new URL(request.path, options.tenantOrigin).searchParams;
            const nativePage = Number(query.get("page"));
            const size = Number(query.get("per_page"));
            assert.ok(nativePage * size <= 1000);
            const start = (nativePage - 1) * size;
            return response({
              results: Array.from({ length: Math.min(size, count - start) }, (_, i) => ({
                id: start + i,
              })),
              count,
              next_page: start + size < count ? "next" : null,
            });
          },
        },
      })) as { results: unknown[]; nextPage: number | null; limit_reached: boolean };
      assert.equal(result.limit_reached, count > 1000);
      rows.push(...result.results);
      page = result.nextPage;
    }
    assert.deepEqual(
      rows,
      Array.from({ length: Math.min(count, 1000) }, (_, id) => ({ id })),
    );
  }
  assert.equal(
    op("zendesk.search").input.safeParse({ query: "x", page: 12, per_page: 99 }).success,
    false,
  );
});

test("Zendesk HTTP comment writes enforce UTF-8 byte bounds without changing accepted text", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [zendeskProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "zendesk-comments",
      displayName: "Zendesk comments",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-zendesk" },
      apiHosts: [options.tenantOrigin],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        ["create", "update"].map((kind) => [
          `zendesk.tickets.${kind}`,
          { enabled: true, contractMajor: 1, options },
        ]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: {
    method: string;
    ticket: {
      comment: { body: string; public: boolean };
      updated_stamp?: string;
      safe_update?: boolean;
    };
  }[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "fixture.zendesk.com") return original(url, init);
    sent.push({ method: init.method, ticket: JSON.parse(String(init.body)).ticket });
    return response(
      { ticket, audit: { id: 456, ticket_id: 123 } },
      init.method === "POST" ? 201 : 200,
    );
  });
  const call = (kind: string, body: string, visibility: boolean) =>
    f.call(`/v1/capabilities/zendesk-comments/zendesk.tickets.${kind}`, {
      bearer: f.app.bearer,
      body: {
        input: {
          ...(kind === "update" ? { ticketId: ticket.id, updated_stamp: ticket.updated_at } : {}),
          ticket: {
            ...(kind === "create" ? { subject: "Report" } : {}),
            comment: { body, public: visibility },
          },
        },
      },
    });
  for (const kind of ["create", "update"]) {
    await t.test(`${kind} refuses oversized comments before dispatch`, async () => {
      for (const body of [
        "文".repeat(24000),
        "😀".repeat(18000),
        "a".repeat(64001),
        "文".repeat(21333) + "ab",
        "😀".repeat(16001),
      ]) {
        const before = sent.length;
        const rejected = await call(kind, body, false);
        assert.equal(rejected.status, 400, await rejected.clone().text());
        assert.equal((await rejected.json()).error.code, "invalid-request");
        assert.equal(sent.length, before);
      }
    });
    await t.test(`${kind} preserves in-bound comments and write semantics`, async () => {
      for (const [i, body] of [
        "a".repeat(64000),
        "文".repeat(21333) + "a",
        "😀".repeat(16000),
        "a".repeat(63000),
        "文".repeat(21000),
      ].entries()) {
        const visibility = i % 2 === 0;
        const before = sent.length;
        const accepted = await call(kind, body, visibility);
        assert.equal(accepted.status, 200, await accepted.clone().text());
        assert.equal(sent.length, before + 1);
        assert.deepEqual(sent.at(-1)!.ticket.comment, { body, public: visibility });
        assert.equal(sent.at(-1)!.method, kind === "create" ? "POST" : "PUT");
        if (kind === "update") {
          assert.equal(sent.at(-1)!.ticket.updated_stamp, ticket.updated_at);
          assert.equal(sent.at(-1)!.ticket.safe_update, true);
        }
        const result = (await accepted.json()).result;
        assert.equal(result.ticket.id, ticket.id);
        assert.equal(result.audit.id, 456);
      }
    });
  }
});
