import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import type { Webhook } from "../src/contracts/operator.ts";
import { verifyDelivery } from "../src/events/verification.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/jira-admin-events.json", import.meta.url), "utf8"),
);
template.definition.webhook.event.account = [{ literal: "11111111-1111-4111-8111-111111111111" }];
const checked = validateDefinition(
  { ...template.definition, id: "jira-events-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
assert.ok(checked.definition);
const config = checked.definition.webhook as Webhook;
const now = new Date("2026-01-01T00:00:00Z");
const secret = "synthetic-webhook-only-secret";
const signature = (body: Buffer, key = secret) =>
  `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
test("Atlassian official raw-body test vector passes signature verification before JSON parsing", () => {
  const body = Buffer.from("Hello World!");
  const known = "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9";
  assert.equal(signature(body, "It's a Secret to Everybody"), known);
  assert.throws(
    () =>
      verifyDelivery(
        config,
        { body, headers: { "x-hub-signature": known }, now },
        "It's a Secret to Everybody",
      ),
    (error: unknown) => {
      assert.equal((error as { code: string }).code, "event-invalid");
      return true;
    },
  );
});
test("Jira admin webhook projects IDs, binds one site and uses verified-body digest replay identity", () => {
  const body = Buffer.from(
    JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: 1767225600000,
      issue: {
        id: "10001",
        key: "DEMO-1",
        fields: { summary: "private", project: { id: "10000" } },
      },
      changelog: { id: "20000", items: [{ toString: "private" }] },
    }),
  );
  const headers = {
    "x-hub-signature": signature(body),
    "x-atlassian-webhook-identifier": "unsigned-one",
  };
  const first = verifyDelivery(config, { headers, body, now }, secret);
  const retry = verifyDelivery(
    config,
    {
      headers: { ...headers, "x-atlassian-webhook-identifier": "unsigned-changed" },
      body,
      now: new Date("2026-01-02"),
    },
    secret,
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0]?.account, "11111111-1111-4111-8111-111111111111");
  assert.equal(first.events[0]?.id, retry.events[0]?.id);
  assert.ok(!JSON.stringify(first).includes("private"));
  assert.deepEqual(JSON.parse(JSON.stringify(first.events[0]?.payload)), {
    issueId: "10001",
    issueKey: "DEMO-1",
    projectId: "10000",
    changelogId: "20000",
    timestamp: 1767225600000,
  });
});
test("Jira signature missing, wrong, duplicated or over changed bytes fails without unsigned fallback", () => {
  const body = Buffer.from('{"webhookEvent":"jira:issue_updated"}');
  for (const headers of [
    {},
    { "x-hub-signature": "sha256=" + "0".repeat(64) },
    { "x-hub-signature": [signature(body), signature(body)] },
  ])
    assert.throws(() => verifyDelivery(config, { body, headers, now }, secret));
  assert.throws(() =>
    verifyDelivery(
      config,
      {
        body: Buffer.concat([body, Buffer.from(" ")]),
        headers: { "x-hub-signature": signature(body) },
        now,
      },
      secret,
    ),
  );
  assert.throws(() =>
    verifyDelivery(
      config,
      { body, headers: { "x-hub-signature": signature(body) }, now },
      undefined,
    ),
  );
});
