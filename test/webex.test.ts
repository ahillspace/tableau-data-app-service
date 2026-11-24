import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { webexProvider } from "../src/extensions/webex/operations.ts";
import { zoomProvider } from "../src/extensions/zoom/operations.ts";

async function run(name: string, input: unknown, body: unknown, link?: string, status = 200) {
  const op = webexProvider.operations.find((o) => o.name === `webex.${name}`)!;
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options!.parse(name === "participants.list" ? { meetingId: "bound-instance" } : {}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        calls++;
        assert.equal(r.host, "https://webexapis.com/v1");
        assert.equal(r.method, "GET");
        if (name === "participants.list") assert.match(r.path, /meetingId=bound-instance/);
        return {
          status,
          headers: link ? [["link", link] as [string, string]] : [],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
  assert.equal(calls, 1);
  return result as any;
}
test("Webex returns one metadata page and validated opaque next page", async () => {
  const next = "https://webexapis.com/v1/rooms?max=25&after=opaque";
  const r = await run(
    "rooms.list",
    {},
    { items: [{ id: "R", title: "Team", type: "group", description: "private" }] },
    `<${next}>; rel="next"`,
  );
  assert.equal(r.nextPage, next);
  assert.doesNotMatch(JSON.stringify(r), /private/);
  assert.equal((await run("rooms.list", { nextPage: next }, { items: [] })).nextPage, null);
});
test("Webex meeting and attendance projections omit join credentials and identities", async () => {
  const r = await run(
    "meetings.list",
    { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" },
    {
      items: [
        {
          id: "M",
          state: "ended",
          password: "secret",
          hostKey: "secret",
          webLink: "secret",
          hostEmail: "secret",
        },
      ],
    },
  );
  assert.doesNotMatch(JSON.stringify(r), /secret/);
  const p = await run(
    "participants.list",
    {},
    {
      items: [
        {
          id: "P",
          joinedTime: "2026-01-01T00:00:00Z",
          leftTime: null,
          email: "secret",
          displayName: "secret",
          devices: [{ secret: true }],
        },
      ],
    },
  );
  assert.doesNotMatch(JSON.stringify(p), /secret/);
  assert.equal(p.result.items[0].leftTime, null);
});
test("Webex rejects external, changed-filter, duplicate and oversized continuations", async () => {
  for (const nextPage of [
    "https://evil.invalid/v1/rooms?max=25&after=x",
    "https://webexapis.com/v1/rooms?max=26&after=x",
    "https://webexapis.com/v1/rooms?max=25&after=x&after=y",
  ]) {
    await assert.rejects(run("rooms.list", { nextPage }, { items: [] }));
  }
  await assert.rejects(
    run(
      "rooms.list",
      { max: 1 },
      {
        items: [
          { id: "1", title: "A", type: "group" },
          { id: "2", title: "B", type: "group" },
        ],
      },
    ),
  );
  await assert.rejects(run("rooms.list", {}, { items: [] }, '<https://evil.invalid/>; rel="next"'));
  await assert.rejects(run("rooms.list", {}, { message: "secret" }, undefined, 429));
});
test("Zoom and Webex presets validate and resolve through actual registry", () => {
  for (const [provider, preset] of [
    [zoomProvider, "zoom-oauth"],
    [zoomProvider, "zoom-admin-oauth"],
    [webexProvider, "webex-oauth"],
  ] as const) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${preset}.json`, import.meta.url), "utf8"),
    );
    const v = validateDefinition({ ...t.definition, id: preset }, { siteIds: new Set() });
    assert.deepEqual(v.errors, []);
    const definition = { ...v.definition, version: 1, generation: 1 } as ConnectionDefinition;
    const registry = new Extensions({ providerPackages: [provider] });
    for (const op of provider.operations) {
      const options =
        op.name === "zoom.reports.meetings"
          ? { userId: "bound" }
          : op.name === "webex.participants.list"
            ? { meetingId: "bound" }
            : {};
      assert.equal(
        registry.resolve(op.name, { contractMajor: 1, enabled: true, options }, definition).ready,
        true,
      );
    }
  }
});
