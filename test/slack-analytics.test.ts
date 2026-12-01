import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { slackMethodCoverage, slackProvider } from "../src/extensions/slack/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const name = "slack.admin.analytics.get-file";
const op = slackProvider.operations.find((op) => op.name === name)!;
const date = "2026-01-15";
async function run(
  input: unknown,
  body: Buffer | string,
  inspect?: (req: ProviderRequest) => void,
  status = 200,
  type = "application/gzip",
) {
  return op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(3000),
    upstream: {
      async request(req) {
        inspect?.(req);
        assert.equal(req.method, "GET");
        assert.equal(req.host, "https://slack.com/api");
        assert.equal(req.body, undefined);
        return {
          status,
          headers: [
            ["Content-Type", type],
            ["retry-after", "20"],
          ],
          body: Readable.from([body]),
        };
      },
    },
  });
}
const gz = (rows: unknown[]) => gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
test("Slack member analytics decodes the documented gzip file and returns activity counts without email addresses", async () => {
  assert.equal(
    slackMethodCoverage({ name: "admin.analytics.getFile", deprecated: false }).operation,
    name,
  );
  assert.equal(slackProvider.operations.filter((r) => r.name === name).length, 1);
  const row = {
    enterprise_id: "E1",
    user_id: "U1",
    date,
    is_active: true,
    is_billable_seat: false,
    search_count: 0,
    slack_huddles_count: 2,
  };
  const data = await run(
    { type: "member", date },
    gz([{ ...row, email_address: "fixture@example.invalid", extra: "private" }]),
    (req) => assert.equal(req.path, "/admin.analytics.getFile?type=member&date=" + date),
  );
  assert.deepEqual(data, { kind: "member", date, rows: [row] });
});
test("Slack channel analytics and undated metadata use distinct requests and retain only their documented projections", async () => {
  const daily = {
    enterprise_id: "E1",
    team_id: "T1",
    channel_id: "C1",
    date,
    visibility: "public",
    messages_posted_count: 0,
    total_members_count: 4,
    is_shared_externally: true,
  };
  assert.deepEqual(
    await run(
      { type: "public_channel", date },
      gz([{ ...daily, externally_shared_with_organizations: [{ domain: "private.invalid" }] }]),
    ),
    { kind: "public_channel", date, rows: [daily] },
  );
  const meta = { channel_id: "C1", name: "reports", date };
  assert.deepEqual(
    await run(
      { type: "public_channel", metadata_only: true },
      gz([{ ...meta, topic: "private", description: "private" }]),
      (req) =>
        assert.equal(req.path, "/admin.analytics.getFile?type=public_channel&metadata_only=true"),
    ),
    { kind: "channel_metadata", rows: [meta] },
  );
  for (const bad of [
    { type: "member" },
    { type: "member", metadata_only: true },
    { type: "public_channel", metadata_only: true, date },
    { type: "member", date: "2026-02-30" },
    { type: "member", date, token: "secret" },
  ])
    assert.equal(op.input.safeParse(bad).success, false);
});
test("Slack rejects invalid gzip, UTF-8, analytics records, mismatched dates and JSON error envelopes", async () => {
  const input = { type: "member", date };
  for (const bad of [
    Buffer.from("not gzip"),
    gzipSync(Buffer.from([0xff])),
    gzipSync("not json"),
    gz([{ enterprise_id: "E1", user_id: "U1", date: "2026-01-14" }]),
    gz([{ channel_id: "C1", date }]),
  ])
    await assert.rejects(
      run(input, bad),
      (e: unknown) => e instanceof ServiceError && e.code === "slack-invalid-response",
    );
  await assert.rejects(
    run(
      input,
      '{"ok":false,"error":"missing_scope","private":"sensitive"}',
      undefined,
      200,
      "application/json; charset=utf-8",
    ),
    (e: unknown) =>
      e instanceof ServiceError &&
      e.code === "slack-api-error" &&
      e.message.includes("missing_scope") &&
      !e.message.includes("sensitive"),
  );
  await assert.rejects(
    run(input, "private rate limit response", undefined, 429, "text/plain"),
    (e: unknown) =>
      e instanceof ServiceError && e.code === "slack-rate-limited" && e.retryAfterSeconds === 20,
  );
});
test("Slack gzip expansion, compressed size and JSONL row counts fail as full-file errors", async () => {
  const input = { type: "member", date };
  const bad = [
    gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1, 32)),
    Buffer.alloc(8 * 1024 * 1024 + 1),
    gzipSync("{}\n".repeat(10001)),
  ];
  for (const bytes of bad)
    await assert.rejects(
      run(input, bytes),
      (e: unknown) => e instanceof ServiceError && e.code === "slack-response-too-large",
    );
});
