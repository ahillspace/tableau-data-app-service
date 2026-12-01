import assert from "node:assert/strict";
import { test } from "node:test";
import { installedExtensions } from "../src/extensions/index.ts";
import reference from "../src/extensions/slack/index-data.json" with { type: "json" };
import { slackMethodCoverage } from "../src/extensions/slack/operations.ts";
import surfaces from "../src/extensions/slack/surfaces.json" with { type: "json" };

test("the Slack package installs seven workflow operations and the reference links only to those operations", () => {
  const installed = installedExtensions()
    .operationSummaries([], "slack")
    .map(({ name }) => name)
    .sort();
  assert.deepEqual(installed, [
    "slack.admin.analytics.get-file",
    "slack.files.remote.add",
    "slack.files.remote.update",
    "slack.files.upload-report",
    "slack.slack-lists.download.get",
    "slack.slack-lists.download.start",
    "slack.webhooks.post",
  ]);
  const referenced = new Set([
    ...reference.methods.flatMap((method) => slackMethodCoverage(method).operation ?? []),
    ...surfaces.endpoints.flatMap(({ namedOperation }) => namedOperation ?? []),
    ...surfaces.workflows.map(({ operation }) => operation),
  ]);
  assert.deepEqual([...referenced].sort(), installed);
  assert.deepEqual(
    reference.methods
      .filter((method) => slackMethodCoverage(method).operation !== null)
      .map(({ name }) => name)
      .sort(),
    [
      "admin.analytics.getFile",
      "files.remote.add",
      "files.remote.update",
      "slackLists.download.get",
      "slackLists.download.start",
    ],
  );
  const postMessage = reference.methods.find(({ name }) => name === "chat.postMessage")!;
  assert.deepEqual(slackMethodCoverage(postMessage), { operation: null, reason: "reference-only" });
  assert.equal(postMessage.httpMethod, "POST");
  assert.ok(postMessage.scopes.bot?.includes("chat:write"));
  const legacyUpload = reference.methods.find(({ name }) => name === "files.upload")!;
  assert.deepEqual(slackMethodCoverage(legacyUpload), { operation: null, reason: "deprecated" });
});
