import assert from "node:assert/strict";
import test from "node:test";
import { inventory, parsePage } from "../scripts/build-slack-index.ts";
import index from "../src/extensions/slack/index-data.json" with { type: "json" };

test("Slack index preserves complete distinct reference identities and factual method fields", () => {
  assert.equal(index.methods.length, 359);
  assert.equal(index.events.length, 154);
  for (const entries of [index.methods, index.events]) {
    assert.equal(new Set(entries.map((entry) => entry.name)).size, entries.length);
    for (const entry of entries)
      assert.ok(entry.docsUrl.startsWith("https://docs.slack.dev/reference/"));
  }
  for (const name of [
    "message.channels",
    "message.groups",
    "message.im",
    "message.mpim",
    "message.app_home",
    "message.session",
  ]) {
    assert.equal(index.events.find((event) => event.name === name)?.type, "message");
  }
  assert.equal(index.events.find((event) => event.name === "message.app_home")?.deprecated, true);
  const method = index.methods.find((entry) => entry.name === "chat.postMessage")!;
  assert.equal(method.httpMethod, "POST");
  assert.equal(method.rateLimitTier, "t5");
  assert.deepEqual(
    index.methods.find((entry) => entry.name === "conversations.history")?.scopes.bot,
    ["groups:history", "im:history", "mpim:history", "channels:history"],
  );
  assert.equal(method.deprecated, false);
  assert.equal(index.methods.find((entry) => entry.name === "files.upload")?.deprecated, true);
  assert.deepEqual(
    method.arguments.find((arg) => arg.name === "channel"),
    { name: "channel", type: "string", required: true },
  );
  assert.ok(method.scopes.bot?.includes("chat:write"));
  assert.ok(
    index.events.some(
      (entry) =>
        entry.name === "message.bot_message" &&
        entry.type === "message" &&
        entry.subtype === "bot_message",
    ),
  );
});

test("every indexed method and event describes a searchable action or trigger", () => {
  for (const item of [...index.methods, ...index.events])
    assert.ok(item.purpose?.trim(), item.name);
  assert.match(index.methods.find((m) => m.name === "chat.postMessage")!.purpose, /alert/);
  assert.match(index.events.find((e) => e.name === "member_joined_channel")!.purpose, /roster/);
});

test("sitemap inventory includes nested message references and removes duplicates", () => {
  const url = "https://docs.slack.dev/reference/events/message/bot_message.md";
  assert.deepEqual(inventory(`- ${url}\n- ${url}`), [url]);
});

test("method parser keeps unknown argument types and uses only documented transport", () => {
  const source =
    '---\nurl: "https://docs.slack.dev/reference/methods/example.test"\nmethod_name: "example.test"\n---\n## Arguments\n### Optional arguments\n**`blocks`**Optional\n';
  const page = parsePage("https://docs.slack.dev/reference/methods/example.test.md", source);
  assert.equal(page.kind, "method");
  if (page.kind !== "method") throw new Error("Unexpected event");
  assert.equal(page.value.httpMethod, null);
  assert.deepEqual(page.value.arguments, [{ name: "blocks", type: null, required: false }]);
});

test("documented comma separated arguments retain their encoding", () => {
  const method = index.methods.find((entry) => entry.name === "conversations.invite");
  const argument = method?.arguments.find((arg) => arg.name === "users");
  assert.ok(argument && "encoding" in argument);
  assert.equal(argument.encoding, "comma-separated");
});

test("platform references expose schemas and receiver requirements without callable methods", () => {
  const group = (id: string) => index.references.find((entry) => entry.id === id)!;
  assert.ok(
    group("block-kit").entries.some((entry) =>
      entry.docsUrl.endsWith("/blocks/data-visualization-block"),
    ),
  );
  const interactions = group("interaction-payloads");
  assert.equal(interactions.kind, "interaction-reference");
  assert.ok(
    interactions.entries.some((entry) => entry.docsUrl.endsWith("/implementing-slash-commands")),
  );
  assert.ok(
    interactions.entries.some((entry) => entry.docsUrl.endsWith("/view-interactions-payload")),
  );
  assert.ok(group("scopes").entries.some((entry) => entry.docsUrl.endsWith("/scopes/chat.write")));
  for (const reference of index.references) {
    assert.ok(reference.entries.length > 0);
    assert.equal(
      new Set(reference.entries.map((entry) => entry.docsUrl)).size,
      reference.entries.length,
    );
    assert.ok(reference.entries.every((entry) => !("operation" in entry)));
  }
});
