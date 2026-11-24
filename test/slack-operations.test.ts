import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { Definition } from "../src/contracts/operator.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import {
  slackCoverage,
  slackOperationName,
  slackProvider,
} from "../src/extensions/slack/operations.ts";

function operation(name: string) {
  const found = slackProvider.operations.find((entry) => entry.name === name);
  assert.ok(found, `Missing ${name}`);
  return found;
}

test("Slack operation names preserve acronym words and every method has one coverage classification", () => {
  assert.equal(slackOperationName("example.getURL"), "slack.example.get-url");
  assert.equal(
    slackOperationName("example.getUploadURLExternal"),
    "slack.example.get-upload-url-external",
  );
  assert.equal(slackOperationName("files.revokePublicURL"), "slack.files.revoke-public-url");
  assert.equal(
    new Set(slackProvider.operations.map((entry) => entry.name)).size,
    slackProvider.operations.length,
  );
  assert.equal(new Set(slackCoverage.map((entry) => entry.name)).size, slackCoverage.length);
  for (const entry of slackCoverage) {
    assert.equal(entry.supported, entry.operation !== null);
    assert.ok(entry.reason);
  }
});

test("Slack governance reporting covers app inventories, workflows, groups, members, channels and metrics", async () => {
  for (const name of [
    "admin.apps.activities.list",
    "admin.apps.approved.list",
    "admin.apps.restricted.list",
    "admin.apps.requests.list",
    "admin.apps.config.lookup",
    "admin.apps.permissions.list",
    "admin.apps.mcp.servers.list",
    "admin.workflows.search",
    "admin.workflows.permissions.lookup",
    "admin.functions.list",
    "admin.usergroups.fetch",
    "admin.users.list",
    "admin.teams.list",
    "admin.conversations.lookup",
    "admin.analytics.members.activity",
    "admin.analytics.messages.metadata",
    "apps.event.authorizations.list",
  ])
    assert.equal(slackCoverage.find((entry) => entry.name === name)?.supported, true, name);
  for (const name of [
    "admin.auth.policy.getEntities",
    "admin.users.session.list",
    "admin.apps.approve",
    "apps.auth.external.get",
    "apps.connections.open",
  ])
    assert.equal(slackCoverage.find((entry) => entry.name === name)?.supported, false, name);
  const method = operation("slack.admin.apps.approved.list");
  await method.run({
    input: method.input.parse({ enterprise_id: "E1", certified: true, cursor: "page2", limit: 50 }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.method, "GET");
        assert.equal(request.host, "https://slack.com/api");
        assert.equal(
          request.path,
          "/admin.apps.approved.list?limit=50&cursor=page2&enterprise_id=E1&certified=true",
        );
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            '{"ok":true,"approved_apps":[{"app":{"id":"A1"}}],"response_metadata":{"next_cursor":"page3"}}',
          ]),
        };
      },
    },
  });
});

test("Slack named package installs and excludes credential and alternate transport methods", () => {
  const extensions = new Extensions({ providerPackages: [slackProvider] });
  const definition = JSON.parse(
    readFileSync(new URL("../examples/slack/definitions/slack-bot.json", import.meta.url), "utf8"),
  ) as Definition;
  assert.equal(
    extensions.resolve(
      "slack.chat.post-message",
      { contractMajor: 1, enabled: true, options: {} },
      definition,
    ).ready,
    true,
  );
  assert.ok(slackProvider.operations.length > 50);
  for (const name of [
    "oauth.v2.access",
    "auth.test",
    "files.getUploadURLExternal",
    "admin.users.session.list",
  ])
    assert.equal(slackCoverage.find((entry) => entry.name === name)?.supported, false, name);
});

test("Slack GET and form methods encode documented comma lists and preserve explicit cursors", async () => {
  for (const [name, input, expected] of [
    [
      "slack.admin.analytics.members.activity",
      { user_ids: ["U1", "U2"], limit: 25, cursor: "next+page" },
      { user_ids: "U1,U2", limit: "25", cursor: "next+page" },
    ],
    [
      "slack.conversations.list",
      { types: "public_channel,private_channel", exclude_archived: true },
      { types: "public_channel,private_channel", exclude_archived: "true" },
    ],
  ] as const) {
    const method = operation(name);
    let requests = 0;
    await method.run({
      input: method.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          requests++;
          const parameters =
            request.method === "GET"
              ? new URL(request.path, "https://slack.com").searchParams
              : new URLSearchParams(String(request.body));
          assert.deepEqual(Object.fromEntries(parameters), expected);
          return {
            status: 200,
            headers: [],
            body: Readable.from(['{"ok":true,"response_metadata":{"next_cursor":"another"}}']),
          };
        },
      },
    });
    assert.equal(requests, 1);
  }
  const method = operation("slack.admin.analytics.members.activity");
  assert.equal(method.input.safeParse({ limit: 1.5 }).success, false);
});

test("Slack nested JSON payloads retain arrays, booleans and objects", async () => {
  const method = operation("slack.canvases.edit");
  const input = {
    canvas_id: "F123",
    changes: [
      { operation: "insert_at_end", document_content: { type: "markdown", markdown: "hello" } },
    ],
  };
  await method.run({
    input: method.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.deepEqual(JSON.parse(String(request.body)), input);
        return { status: 200, headers: [], body: Readable.from(['{"ok":true}']) };
      },
    },
  });
});

test("Slack rate limits expose bounded retry hints without consuming the body", async () => {
  const method = operation("slack.chat.post-message");
  for (const [header, expected] of [
    ["30", 30],
    ["-1", undefined],
    ["arbitrary", undefined],
    ["99999999999999999999999", undefined],
  ] as const) {
    const body = new Readable({
      read() {
        throw new Error("Rate-limit body must not be read");
      },
    });
    await assert.rejects(
      method.run({
        input: { channel: "C1" },
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return { status: 429, headers: [["Retry-After", header]], body };
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { retryAfterSeconds?: number }).retryAfterSeconds, expected);
        return true;
      },
    );
    assert.equal(body.destroyed, true);
  }
});

test("Slack response size cap terminates the stream and reports uncertain mutation outcome", async () => {
  const method = operation("slack.chat.post-message");
  const body = Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1)]);
  await assert.rejects(
    method.run({
      input: { channel: "C1" },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return { status: 200, headers: [], body };
        },
      },
    }),
    { code: "slack-response-too-large", upstream: "may-have-been-sent" },
  );
  assert.equal(body.destroyed, true);
});

test("Slack messages preserve native optional fields and reject undeclared credential overrides", async () => {
  const method = operation("slack.chat.post-message");
  const input = { channel: "C123", text: "hello", thread_ts: "123.456", unfurl_links: false };
  assert.equal(method.input.safeParse(input).success, true);
  for (const key of ["token", "host", "headers", "authorization"])
    assert.equal(method.input.safeParse({ ...input, [key]: "secret" }).success, false);
  let sent: ProviderRequest | undefined;
  const result = await method.run({
    input: method.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        sent = request;
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            JSON.stringify({
              ok: true,
              ts: "123.789",
              message: { text: "hello" },
              response_metadata: { next_cursor: "next" },
            }),
          ]),
        };
      },
    },
  });
  assert.equal(sent?.host, "https://slack.com/api");
  assert.equal(sent?.path, "/chat.postMessage");
  assert.equal(sent?.method, "POST");
  assert.deepEqual(JSON.parse(String(sent?.body)), input);
  assert.deepEqual(result, {
    ok: true,
    ts: "123.789",
    message: { text: "hello" },
    response_metadata: { next_cursor: "next" },
  });
});

test("Slack API, HTTP, rate-limit and invalid responses fail without retries or response leakage", async () => {
  const method = operation("slack.chat.post-message");
  for (const [status, body, code] of [
    [200, '{"ok":false,"error":"channel_not_found","secret":"hidden"}', "slack-api-error"],
    [429, "hidden", "slack-rate-limited"],
    [503, "hidden", "slack-http-error"],
    [200, "hidden", "slack-invalid-response"],
    [200, '{"value":"hidden"}', "slack-invalid-response"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      method.run({
        input: { channel: "C123", text: "hello" },
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { status, headers: [], body: Readable.from([body]) };
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        assert.equal((error as Error).message.includes("hidden"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
