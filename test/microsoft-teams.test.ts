import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import readTemplate from "../src/catalog/templates/microsoft-teams.json" with { type: "json" };
import sendTemplate from "../src/catalog/templates/microsoft-teams-delivery.json" with {
  type: "json",
};
import { Extensions } from "../src/connections/extensions.ts";
import { microsoftTeamsProvider } from "../src/extensions/microsoft-teams/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const teamId = "11111111-1111-4111-8111-111111111111",
  channelId = "19:example@thread.tacv2";
const options = { teamId, channelId };
const parent = "1700000000000",
  reply = "1700000000001";
const message = {
  id: parent,
  createdDateTime: "2026-11-24T00:00:00Z",
  channelIdentity: { teamId, channelId },
  body: { content: "private message" },
  from: { user: { displayName: "private", email: "private" } },
  webUrl: "https://private.invalid",
  attachments: [{ contentUrl: "https://private.invalid" }],
};
const op = (name: string) =>
  microsoftTeamsProvider.operations.find(
    (operation) => operation.name === `microsoft-teams.${name}`,
  )!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  status = name.endsWith("post-report") ? 201 : 200,
  expectedCalls = 1,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(
        ["team.get", "channels.list"].includes(name) ? { teamId } : options,
      ),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "7"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, expectedCalls);
  }
}
test("Teams package/presets restrict API subtree and separate delegated send from read grants", () => {
  loadCatalog([readTemplate, sendTemplate]);
  new Extensions({ providerPackages: [microsoftTeamsProvider] });
  assert.equal(microsoftTeamsProvider.operations.length, 9);
  assert.deepEqual(sendTemplate.definition.apiHosts, ["https://graph.microsoft.com/v1.0/teams"]);
  assert.deepEqual(sendTemplate.definition.scopes, [
    "offline_access",
    "https://graph.microsoft.com/ChannelMessage.Send",
  ]);
  assert.ok(sendTemplate.definition.authentication.tokenEndpoint.includes("YOUR_TENANT_ID"));
  for (const operation of microsoftTeamsProvider.operations) {
    operation.input.parse(operation.example);
    assert.equal(
      operation.input.safeParse({ ...(operation.example as object), teamId }).success,
      false,
    );
    if (operation.name.endsWith("post-report"))
      assert.deepEqual(operation.requirements?.authentication, ["authorization_code"]);
  }
});
test("team and channel metadata use bound IDs and strip arbitrary links", async () => {
  assert.deepEqual(
    await run(
      "team.get",
      {},
      { id: teamId, displayName: "Reporting", webUrl: "https://private.invalid" },
    ),
    { id: teamId, displayName: "Reporting" },
  );
  assert.deepEqual(
    await run(
      "channel.get",
      {},
      { id: channelId, displayName: "Reports", membershipType: "standard", email: "private" },
    ),
    { id: channelId, displayName: "Reports", membershipType: "standard" },
  );
  assert.deepEqual(
    await run("channels.list", {}, { value: [{ id: channelId, displayName: "Reports" }] }),
    { value: [{ id: channelId, displayName: "Reports" }], next: null },
  );
});
test("channel metadata preserves nullable favorite settings in details and paginated inventory", async () => {
  const next = `https://graph.microsoft.com/v1.0/teams/${teamId}/channels?$skiptoken=next`;
  const rows = [null, false, true, undefined].map((favorite, index) => ({
    id: index === 0 ? channelId : `19:channel${index}@thread.tacv2`,
    membershipType: "shared",
    ...(favorite === undefined ? {} : { isFavoriteByDefault: favorite }),
  }));
  assert.deepEqual(await run("channels.list", {}, { value: rows, "@odata.nextLink": next }), {
    value: rows,
    next,
  });
  const captures: ProviderRequest[] = [];
  assert.deepEqual(await run("channels.list", { cursor: next }, { value: [] }, captures), {
    value: [],
    next: null,
  });
  assert.equal(captures[0]?.path, `/${teamId}/channels?$skiptoken=next`);
  for (const row of rows) {
    const detail = { ...row, id: channelId };
    assert.deepEqual(await run("channel.get", {}, detail), detail);
  }
  for (const name of ["channels.list", "channel.get"]) {
    const invalid = { id: channelId, isFavoriteByDefault: "false" };
    await assert.rejects(run(name, {}, name === "channels.list" ? { value: [invalid] } : invalid), {
      code: "teams-invalid-response",
    });
  }
  await assert.rejects(
    run("channel.get", {}, { id: "19:other@thread.tacv2", isFavoriteByDefault: null }),
    { code: "teams-invalid-response" },
  );
});
test("message/reply metadata preserves native order without message bodies/people or unsupported OData", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "messages.list",
    { top: 2 },
    { value: [{ ...message, id: reply, lastModifiedDateTime: "2020-01-01T00:00:00Z" }, message] },
    captures,
  )) as { value: { id: string }[] };
  assert.deepEqual(
    result.value.map((row) => row.id),
    [reply, parent],
  );
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(
    captures[0]?.path,
    `/${teamId}/channels/${encodeURIComponent(channelId)}/messages?%24top=2`,
  );
  await run("messages.get", { messageId: parent }, message);
  await run(
    "replies.get",
    { messageId: parent, replyId: reply },
    { ...message, id: reply, replyToId: parent },
  );
  await run(
    "replies.list",
    { messageId: parent },
    { value: [{ ...message, id: reply, replyToId: parent }] },
  );
  assert.equal(op("messages.list").input.safeParse({ top: 51 }).success, false);
  assert.equal(
    op("messages.list").input.safeParse({ orderBy: "createdDateTime desc" }).success,
    false,
  );
});
test("Teams next links tolerate equivalent channel encoding and reject cross-channel/host projection changes", async () => {
  const next = `https://graph.microsoft.com/v1.0/teams/${teamId}/channels/${channelId}/messages?$top=2&$skiptoken=opaque%2B%2F%3D`;
  const result = (await run(
    "messages.list",
    { top: 2 },
    { value: [], "@odata.nextLink": next },
  )) as { next: string };
  assert.equal(result.next, next);
  const captures: ProviderRequest[] = [];
  await run("messages.list", { top: 2, cursor: next }, { value: [] }, captures);
  assert.ok(
    captures[0]?.path.includes("%24skiptoken=opaque%2B%2F%3D") ||
      captures[0]?.path.includes("$skiptoken=opaque%2B%2F%3D"),
  );
  for (const cursor of [
    next.replace("graph.microsoft.com", "evil.invalid"),
    next.replace(channelId, "other"),
    next + "&$expand=replies",
    next.replace("$top=2", "$top=3"),
  ])
    await assert.rejects(run("messages.list", { top: 2, cursor }, { value: [] }, [], 200, 0), {
      code: "invalid-input",
      upstream: "not-sent",
    });
});
test("delegated report posting/reply sends literal plain text once and returns projected confirmed metadata", async () => {
  for (const [name, input, response] of [
    ["messages.post-report", { text: "Revenue < 10 & pipeline > 5\nWeekly report" }, message],
    [
      "replies.post-report",
      { messageId: parent, text: "Updated report" },
      { ...message, id: reply, replyToId: parent },
    ],
  ] as const) {
    const captures: ProviderRequest[] = [];
    const result = await run(name, input, response, captures);
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.equal(captures[0]?.method, "POST");
    assert.deepEqual(JSON.parse(String(captures[0]?.body)), {
      body: { contentType: "text", content: input.text },
    });
    assert.ok(
      captures[0]?.path.endsWith(name.startsWith("replies") ? `/${parent}/replies` : "/messages"),
    );
  }
  assert.equal(
    op("messages.post-report").input.safeParse({ text: " ", mentions: [] }).success,
    false,
  );
  assert.equal(
    op("messages.post-report").input.safeParse({ text: "x".repeat(4001) }).success,
    false,
  );
  await assert.rejects(
    run(
      "messages.post-report",
      { text: "Report" },
      { id: parent, channelIdentity: { teamId, channelId: "other" } },
    ),
    (error) => error instanceof ServiceError && error.confirmedResource?.id === parent,
  );
});
test("Teams delivery errors and rate limits never replay or expose raw upstream text", async () => {
  for (const status of [403, 429, 503])
    await assert.rejects(
      run("messages.post-report", { text: "Report" }, { message: "private" }, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 7),
    );
  await assert.rejects(
    run("messages.post-report", { text: "Report" }, { id: parent, replyToId: "invalid" }),
    (error) => error instanceof ServiceError && error.confirmedResource?.id === parent,
  );
});

test("Teams message pages accept token-only native continuations", async () => {
  for (const name of ["messages.list", "replies.list"]) {
    const suffix = name === "replies.list" ? `/${parent}/replies` : "";
    const input = { top: 3, ...(name === "replies.list" ? { messageId: parent } : {}) };
    const next = `https://graph.microsoft.com/v1.0/teams/${teamId}/channels/${channelId}/messages${suffix}?$skiptoken=opaque%2B%2F%3D`;
    const first = await run(name, input, { value: [{ id: reply }], "@odata.nextLink": next });
    assert.deepEqual(first, { value: [{ id: reply }], next });
    const captures: ProviderRequest[] = [];
    assert.deepEqual(await run(name, { ...input, cursor: next }, { value: [] }, captures), {
      value: [],
      next: null,
    });
    assert.ok(captures[0]?.path.endsWith("?$skiptoken=opaque%2B%2F%3D"));
    for (const cursor of [
      next.replace(channelId, "other"),
      next + "&$top=4",
      next + "&$skiptoken=duplicate",
      next + "&$expand=replies",
    ]) {
      await assert.rejects(run(name, { ...input, cursor }, { value: [] }, [], 200, 0), {
        code: "invalid-input",
        upstream: "not-sent",
      });
    }
  }
});

async function expectMalformedLink(name: string, input: Record<string, unknown>, cursor: string) {
  await assert.rejects(run(name, input, { value: [], "@odata.nextLink": cursor }, [], 200, 1), {
    status: 502,
    code: "teams-invalid-response",
    upstream: "may-have-been-sent",
  });
  await assert.rejects(run(name, { ...input, cursor }, { value: [] }, [], 200, 0), {
    status: 400,
    code: "invalid-input",
    upstream: "not-sent",
  });
}

test("Teams distinguishes malformed provider next links from caller cursors", async () => {
  for (const name of ["messages.list", "replies.list", "channels.list"]) {
    const path = `/teams/${teamId}/channels${name === "channels.list" ? "" : `/${channelId}/messages${name === "replies.list" ? `/${parent}/replies` : ""}`}`;
    const input =
      name === "channels.list"
        ? {}
        : { top: 3, ...(name === "replies.list" ? { messageId: parent } : {}) };
    const cursor = `https://graph.microsoft.com/v1.0${path}?$top=2&$skiptoken=opaque`;
    await expectMalformedLink(name, input, cursor);
  }
});

test("Teams requires an opaque token when a message continuation omits top", async () => {
  for (const name of ["messages.list", "replies.list"]) {
    const path = `/teams/${teamId}/channels/${channelId}/messages${name === "replies.list" ? `/${parent}/replies` : ""}`;
    const input = { top: 3, ...(name === "replies.list" ? { messageId: parent } : {}) };
    const cursor = `https://graph.microsoft.com/v1.0${path}?$skip=3`;
    await expectMalformedLink(name, input, cursor);
  }
});

test("Teams rejects unusable response cursors on every list", async () => {
  for (const name of ["messages.list", "replies.list", "channels.list"]) {
    const path = `/teams/${teamId}/channels${name === "channels.list" ? "" : `/${channelId}/messages${name === "replies.list" ? `/${parent}/replies` : ""}`}`;
    const input =
      name === "channels.list"
        ? {}
        : { top: 3, ...(name === "replies.list" ? { messageId: parent } : {}) };
    for (const next of [
      "",
      `https://graph.microsoft.com/v1.0${path}?$skiptoken=${"x".repeat(16384)}`,
    ]) {
      await assert.rejects(run(name, input, { value: [], "@odata.nextLink": next }), {
        status: 502,
        code: "teams-invalid-response",
        upstream: "may-have-been-sent",
      });
    }
    assert.deepEqual(await run(name, input, { value: [] }), { value: [], next: null });
  }
});

test("Teams detects equivalent continuation repeats and preserves distinct token requests", async () => {
  for (const name of ["messages.list", "replies.list", "channels.list"]) {
    const path = `/teams/${teamId}/channels${name === "channels.list" ? "" : `/${channelId}/messages${name === "replies.list" ? `/${parent}/replies` : ""}`}`;
    const input =
      name === "channels.list"
        ? {}
        : { top: 3, ...(name === "replies.list" ? { messageId: parent } : {}) };
    const cursor = `https://graph.microsoft.com/v1.0${path}?${name === "channels.list" ? "" : "$top=3&"}$skiptoken=abc%2B`;
    const equivalents = [
      cursor,
      cursor.replace(channelId, encodeURIComponent(channelId)).replace("%2B", "%2b"),
    ];
    if (name !== "channels.list") equivalents.push(cursor.replace("$top=3&", ""));
    for (const next of equivalents) {
      await assert.rejects(
        run(name, { ...input, cursor }, { value: [], "@odata.nextLink": next }),
        { status: 502, code: "teams-invalid-response", upstream: "may-have-been-sent" },
      );
    }
    const captures: ProviderRequest[] = [];
    const next = cursor.replace("abc%2B", "different%2B");
    assert.deepEqual(
      await run(name, { ...input, cursor }, { value: [], "@odata.nextLink": next }, captures),
      { value: [], next },
    );
    assert.ok(captures[0]?.path.endsWith(cursor.slice(cursor.indexOf("?"))));
  }
});
