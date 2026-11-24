import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { youtubeProvider } from "../src/extensions/youtube/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/youtube-oauth.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "youtube-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [youtubeProvider] });
const options = { channelIds: ["UCexample"], contentOwnerId: "owner_1" };
const headers = [
  "day",
  "views",
  "estimatedMinutesWatched",
  "averageViewDuration",
  "likes",
  "comments",
  "shares",
  "subscribersGained",
  "subscribersLost",
].map((name, i) => ({
  name,
  columnType: i ? "METRIC" : "DIMENSION",
  dataType: i ? "FLOAT" : "STRING",
}));
const report = {
  kind: "youtubeAnalytics#resultTable",
  columnHeaders: headers,
  rows: [["2026-01-01", 100, 200, 120, 3, 4, 5, 6, 7]],
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of youtubeProvider.operations)
  test(`${descriptor.name} registered OAuth wire`, async () => {
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options },
      definition,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    const analytics = descriptor.name.includes("analytics");
    const result = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const url = destination(definition, req.path, req.host).url;
          assert.equal(req.method, "GET");
          assert.equal(
            url.origin,
            analytics
              ? "https://youtubeanalytics.googleapis.com"
              : "https://youtube.googleapis.com",
          );
          if (analytics) {
            assert.equal(url.searchParams.get("dimensions"), "day");
            assert.equal(url.searchParams.get("sort"), "day");
            assert.equal(
              url.searchParams.get("ids"),
              descriptor.name.includes("owner") ? "contentOwner==owner_1" : "channel==UCexample",
            );
            assert.equal(
              url.searchParams.get("filters"),
              descriptor.name.includes("owner") ? "channel==UCexample" : null,
            );
          } else assert.equal(url.pathname, "/youtube/v3/channels");
          return response(
            analytics
              ? report
              : {
                  items: [
                    {
                      id: "UCexample",
                      snippet: { title: "Example", description: "private" },
                      statistics: { viewCount: "9007199254740993" },
                    },
                  ],
                  nextPageToken: "opaque",
                },
          );
        },
      },
    });
    op.output.parse(result);
    assert.ok(!JSON.stringify(result).includes("private"));
  });
const op = youtubeProvider.operations.find((v) => v.name === "youtube.analytics.owner-daily")!;
const run = (body: unknown, status = 200, opts: unknown = options) =>
  op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(opts),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("channel and owner settings fail closed before reporting", async () => {
  await assert.rejects(() => run(report, 200, { channelIds: [] }), /Bind this channel/);
  await assert.rejects(() => run(report, 200, { channelIds: ["UCexample"] }), /Bind the CMS/);
  assert.equal(
    op.input.safeParse({ ...(op.example as object), filters: "channel==OTHER" }).success,
    false,
  );
});
test("report headers, cells, bounds and provider errors cannot masquerade as success", async () => {
  for (const body of [
    { errors: {} },
    { ...report, columnHeaders: [...headers].reverse() },
    { ...report, rows: [["2026-01-01", "100", 1, 1, 1, 1, 1, 1, 1]] },
    { ...report, rows: Array(1001).fill(report.rows[0]) },
  ])
    await assert.rejects(() => run(body));
  await assert.rejects(() => run({ error: { message: "secret" } }, 403));
  await assert.rejects(() => run({}, 429));
});
test("empty delayed report and candidate offset preserve provider semantics", async () => {
  const empty = await run({ ...report, rows: undefined });
  assert.deepEqual(op.output.parse(empty), {
    httpStatus: 200,
    result: { kind: report.kind, columnHeaders: headers, rows: [] },
    nextStartIndex: null,
  });
  let query = "";
  const value = await op.run({
    input: op.input.parse({ ...(op.example as object), startIndex: 5, maxResults: 1 }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        query = req.path;
        return response(report);
      },
    },
  });
  assert.equal((op.output.parse(value) as { nextStartIndex: number }).nextStartIndex, 6);
  assert.equal(new URL(query, "https://example.invalid").searchParams.get("startIndex"), "5");
});
