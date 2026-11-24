import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { Extensions } from "../src/connections/extensions.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import type { Definition } from "../src/contracts/operator.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { slackEnterpriseOperations } from "../src/extensions/slack/enterprise.ts";
import { slackPublicOperations } from "../src/extensions/slack/public.ts";
import surfaces from "../src/extensions/slack/surfaces.json" with { type: "json" };
import { slackIncomingWebhook } from "../src/extensions/slack/webhook.ts";
import { ServiceError } from "../src/platform/errors.ts";

const operation = (name: string) => {
  const found = [...slackEnterpriseOperations, ...slackPublicOperations, slackIncomingWebhook].find(
    (entry) => entry.name === name,
  );
  assert.ok(found, name);
  return found;
};
const stream = (value: unknown) => Readable.from([JSON.stringify(value)]);

const fixtures: [string, unknown, unknown, string, string, string][] = [
  [
    "slack.audit.logs.list",
    { limit: 5, action: ["user_login", "file_uploaded"], cursor: "next+/", oldest: 1, latest: 9 },
    { entries: [], response_metadata: { next_cursor: "more" } },
    "https://api.slack.com/audit/v1",
    "/logs",
    "GET",
  ],
  [
    "slack.scim.users.list",
    { startIndex: 2, count: 5, filter: 'userName eq "someone"' },
    {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      Resources: [{ id: "U123" }],
      totalResults: 9,
      startIndex: 2,
      itemsPerPage: 1,
    },
    "https://api.slack.com/scim/v2",
    "/Users",
    "GET",
  ],
  [
    "slack.scim.groups.list",
    { startIndex: 1, count: 5 },
    { schemas: [], Resources: [], totalResults: 0, startIndex: 1, itemsPerPage: 0 },
    "https://api.slack.com/scim/v2",
    "/Groups",
    "GET",
  ],
  [
    "slack.scim.users.get",
    { id: "U123" },
    { schemas: [], id: "U123", userName: "someone" },
    "https://api.slack.com/scim/v2",
    "/Users/U123",
    "GET",
  ],
  [
    "slack.scim.groups.get",
    { id: "S123" },
    { schemas: [], id: "S123", displayName: "Group" },
    "https://api.slack.com/scim/v2",
    "/Groups/S123",
    "GET",
  ],
  [
    "slack.status.current",
    {},
    { status: "ok", active_incidents: [] },
    "https://slack-status.com/api/v2.0.0",
    "/current",
    "GET",
  ],
  [
    "slack.status.history",
    {},
    [{ id: 1, title: "Past incident" }],
    "https://slack-status.com/api/v2.0.0",
    "/history",
    "GET",
  ],
  [
    "slack.legal-hold.policies.list",
    { limit: 5, cursor: "next+", status: "ACTIVE" },
    { ok: true, policies: [], response_metadata: { next_cursor: "more" } },
    "https://slack.com/api",
    "/admin.legalHold.policies.list",
    "POST",
  ],
  [
    "slack.legal-hold.policies.info",
    { policy_id: "H123" },
    { ok: true, policy: { id: "H123" } },
    "https://slack.com/api",
    "/admin.legalHold.policies.info",
    "POST",
  ],
  [
    "slack.legal-hold.entities.list",
    { policy_id: "H123", limit: 5, include_deleted: false },
    { ok: true, entities: [] },
    "https://slack.com/api",
    "/admin.legalHold.entities.list",
    "POST",
  ],
];

for (const [name, input, result, host, path, method] of fixtures) {
  test(`${name} uses its exact route and native envelope in one request`, async () => {
    const op = operation(name);
    let calls = 0;
    const parsed = op.input.parse(input);
    const actual = await op.run({
      input: parsed,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request: ProviderRequest) {
          calls++;
          assert.equal(request.host, host);
          assert.equal(request.method, method);
          assert.equal(request.path.split("?")[0], path);
          assert.equal(
            request.headers?.some(([key]) => /authorization|token/i.test(key)),
            false,
          );
          const params =
            method === "POST"
              ? new URLSearchParams(String(request.body))
              : new URL(request.path, host).searchParams;
          if (name.endsWith(".get") || name.startsWith("slack.status."))
            assert.equal(params.size, 0);
          else {
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>))
              assert.equal(params.get(key), Array.isArray(value) ? value.join(",") : String(value));
          }
          if (method === "POST")
            assert.ok(
              request.headers?.some(
                ([key, value]) =>
                  key === "content-type" && value === "application/x-www-form-urlencoded",
              ),
            );
          return { status: 200, headers: [], body: stream(result) };
        },
      },
    });
    assert.deepEqual(actual, result);
    assert.equal(calls, 1);
    assert.ok(op.output.safeParse(actual).success);
    assert.ok(z.toJSONSchema(op.input));
  });
}

test("Special Slack input contracts reject arbitrary URLs, credentials and out-of-bounds paging", () => {
  for (const op of slackEnterpriseOperations) {
    assert.equal(
      op.input.safeParse({ ...(op.example as object), host: "https://evil.example" }).success,
      false,
    );
    assert.equal(op.input.safeParse({ ...(op.example as object), token: "secret" }).success, false);
  }
  assert.equal(operation("slack.scim.users.list").input.safeParse({ count: 1001 }).success, false);
  assert.equal(
    operation("slack.scim.users.list").input.safeParse({ startIndex: 0 }).success,
    false,
  );
  assert.equal(
    operation("slack.scim.users.get").input.safeParse({ id: "../Users" }).success,
    false,
  );
  assert.equal(
    operation("slack.audit.logs.list").input.safeParse({ oldest: 9, latest: 1 }).success,
    false,
  );
  assert.equal(
    operation("slack.audit.logs.list").input.safeParse({ action: Array(31).fill("user_login") })
      .success,
    false,
  );
});

for (const [status, body, expected] of [
  [429, "sensitive refusal", "slack-rate-limited"],
  [403, "sensitive refusal", "slack-http-error"],
  [302, "sensitive redirect", "slack-http-error"],
  [200, '{"ok":false,"error":"sensitive refusal"}', "slack-api-error"],
  [200, '{"error":"sensitive refusal"}', "slack-invalid-response"],
  [200, "not JSON", "slack-invalid-response"],
] as const) {
  test(`Supplemental Slack ${status} ${expected} does not retry or expose response details`, async () => {
    let calls = 0;
    const op = operation("slack.audit.logs.list");
    await assert.rejects(
      op.run({
        input: op.input.parse({}),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { status, headers: [["Retry-After", "12"]], body: Readable.from([body]) };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, expected);
        assert.equal(error.retryAfterSeconds, status === 429 ? 12 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("Supplemental Slack response collection is bounded", async () => {
  const op = operation("slack.status.history");
  await assert.rejects(
    op.run({
      input: {},
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return {
            status: 200,
            headers: [],
            body: Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1)]),
          };
        },
      },
    }),
    (error: unknown) => error instanceof ServiceError && error.code === "slack-response-too-large",
  );
});

test("Slack supplemental surfaces link only implemented named operations", () => {
  for (const surface of surfaces.endpoints) {
    if (surface.namedOperation) operation(surface.namedOperation);
    assert.ok(surface.source.startsWith("https://docs.slack.dev/"));
  }
  for (const op of [...slackEnterpriseOperations, ...slackPublicOperations, slackIncomingWebhook])
    assert.ok(
      surfaces.endpoints.some((entry) => entry.namedOperation === op.name),
      op.name,
    );
});

// Template validation and package registration use the same engine as installed definitions.
test("Slack supplemental templates isolate new origins and anonymous status authentication", () => {
  const extensions = new Extensions({
    providerPackages: [
      { id: "slack", version: "1.0.0", apiMajor: 1, operations: slackEnterpriseOperations },
    ],
  });
  for (const kind of ["audit", "scim", "status"] as const) {
    const template = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/slack-${kind}.json`, import.meta.url), "utf8"),
    );
    const d = { ...template.definition, id: `slack-${kind}` } as Definition;
    const validated = validateDefinition(d, { siteIds: new Set() });
    assert.deepEqual(validated.errors, []);
    assert.equal(d.authentication.method, kind === "status" ? "none" : "static");
    assert.equal(d.apiHosts.length, 1);
    assert.equal(
      extensions.resolve(
        kind === "status"
          ? "slack.status.current"
          : kind === "audit"
            ? "slack.audit.logs.list"
            : "slack.scim.users.list",
        { contractMajor: 1, enabled: true, options: {} },
        d,
      ).ready,
      true,
    );
  }
});
