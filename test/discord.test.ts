import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { discordProvider } from "../src/extensions/discord/operations.ts";

const guildId = "100",
  channelId = "200";
const channel = { id: channelId, guild_id: guildId, type: 0, name: "reports", topic: "private" };
const message = {
  id: "300",
  channel_id: channelId,
  timestamp: "2026-01-01T00:00:00Z",
  edited_timestamp: null,
  type: 0,
  pinned: false,
  content: "private",
  author: { id: "private" },
  attachments: [{ url: "private" }],
};
async function run(
  kind: string,
  input: object = {},
  opts: object = {},
  rows: unknown = [message],
  c: unknown = channel,
  status = 200,
) {
  const op = discordProvider.operations.find((x) => x.name === `discord.${kind}`)!;
  const requests: any[] = [];
  const result = await op.run({
    input,
    options: { guildId, channelId, ...opts },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status: requests.length === 1 ? 200 : status,
          headers: [],
          body: Readable.from([JSON.stringify(requests.length === 1 ? c : rows)]),
        };
      },
    },
  });
  return { result: result as any, requests };
}
test("Discord destination preflight and paged metadata omit message content and identities", async () => {
  const r = await run("messages.list", { limit: 1, before: "400" });
  assert.equal(r.requests.length, 2);
  assert.equal(r.requests[1].host, "https://discord.com/api/v10/channels");
  assert.equal(r.requests[1].path, "/200/messages?limit=1&before=400");
  assert.equal(r.result.before, "300");
  assert.doesNotMatch(JSON.stringify(r.result), /private|content|author|attachments/);
  await assert.rejects(run("messages.list", {}, {}, [message], { ...channel, guild_id: "101" }));
  await assert.rejects(run("messages.list", {}, {}, [{ ...message, channel_id: "201" }]));
  await assert.rejects(run("messages.list", { before: "300" }));
  await assert.rejects(run("messages.list", {}, {}, { code: 50001 }, channel, 403));
});
test("Discord delivery is explicit and suppresses every allowed mention, embeds and push", async () => {
  await assert.rejects(run("report.send", { text: "report" }));
  const r = await run(
    "report.send",
    { text: "@everyone <@100> report" },
    { allowDelivery: true },
    message,
  );
  const b = JSON.parse(r.requests[1].body);
  assert.deepEqual(b.allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
  assert.equal(b.flags, 4100);
  assert.equal(b.tts, false);
  assert.equal(r.requests[1].method, "POST");
  assert.doesNotMatch(JSON.stringify(r.result), /private/);
});
test("Discord preset binds Bot prefix and bounded strict schemas", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/discord.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.deepEqual(t.definition.credentialPlacement, {
    kind: "header",
    name: "Authorization",
    prefix: "Bot ",
  });
  const op = discordProvider.operations[1]!;
  assert.equal(op.input.safeParse({ limit: 101 }).success, false);
  assert.equal(
    op.options.safeParse({ guildId, channelId, host: "https://evil.invalid" }).success,
    false,
  );
});
