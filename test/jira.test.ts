import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { Definition } from "../src/contracts/operator.ts";
import { jiraProvider } from "../src/extensions/jira/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const cloudId = "12345678-1234-4234-8234-123456789abc";
const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/jira-cloud.json", import.meta.url), "utf8"),
);
const op = (name: string) => {
  const found = jiraProvider.operations.find((entry) => entry.name === name);
  assert.ok(found);
  return found;
};
function response(value: unknown, status = 200, headers: [string, string][] = []) {
  return { status, headers, body: Readable.from([JSON.stringify(value)]) };
}

test("Jira template validates and package bindings select a fixed gateway with tenant options", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://api.atlassian.com"]);
  assert.deepEqual(template.definition.credentialPlacement, { kind: "basic" });
  const extensions = new Extensions({ providerPackages: [jiraProvider] });
  const definition = { ...template.definition, id: "jira", generation: 1 } as Definition;
  assert.equal(
    extensions.resolve(
      "jira.issues.search",
      { contractMajor: 1, enabled: true, options: { cloudId } },
      definition,
    ).ready,
    true,
  );
  assert.equal(
    op("jira.issues.search").options.safeParse({ cloudId: "../../other" }).success,
    false,
  );
  assert.equal(
    op("jira.issues.get").input.safeParse({ issueIdOrKey: "DEMO-1/../../other" }).success,
    false,
  );
});

test("Jira normal workflow sends exact gateway traffic, uses Basic placement and keeps identities", async () => {
  const requests: ProviderRequest[] = [];
  // Response envelopes and statuses checked against Atlassian's published REST v3 OpenAPI.
  const replies = [
    response({
      values: [{ id: "10000", key: "DEMO", name: "Demo" }],
      startAt: 0,
      maxResults: 25,
      isLast: true,
    }),
    response([{ id: "summary", name: "Summary" }]),
    response({ issueTypes: [{ id: "10001", name: "Task" }], startAt: 0, maxResults: 25, total: 1 }),
    response({
      fields: [{ fieldId: "summary", name: "Summary", required: true }],
      startAt: 0,
      maxResults: 25,
      total: 1,
    }),
    response({
      issues: [{ id: "10001", key: "DEMO-1", fields: { summary: "Report" } }],
      isLast: false,
      nextPageToken: "opaque+next/page",
    }),
    response({ issues: [], isLast: true, nextPageToken: null }),
    response({ id: "10001", key: "DEMO-1", fields: { summary: "Report" } }),
    response(
      { id: "10002", key: "DEMO-2", self: "https://example.atlassian.net/rest/api/3/issue/10002" },
      201,
    ),
    response({ id: "10003", body: { type: "doc", version: 1, content: [] } }, 201),
  ];
  async function call(name: string, input: unknown) {
    const operation = op(name);
    return operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ cloudId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          requests.push(request);
          const outgoing = { target: request.path, headers: [...(request.headers ?? [])] };
          placeCredential(
            outgoing,
            { kind: "basic" },
            { input: { kind: "basic", username: "viewer@example.com", password: "fixture-token" } },
          );
          assert.equal(
            outgoing.headers.find(([key]) => key === "authorization")?.[1],
            `Basic ${Buffer.from("viewer@example.com:fixture-token").toString("base64")}`,
          );
          assert.ok(!request.path.includes("fixture-token"));
          const reply = replies.shift();
          assert.ok(reply);
          return reply;
        },
      },
    });
  }
  await call("jira.projects.list", { maxResults: 25 });
  await call("jira.fields.list", {});
  await call("jira.create.issue-types", { projectIdOrKey: "DEMO" });
  await call("jira.create.fields", { projectIdOrKey: "DEMO", issueTypeId: "10001" });
  const page = (await call("jira.issues.search", {
    jql: "project = DEMO",
    fields: ["summary"],
    maxResults: 25,
  })) as { nextPageToken: string };
  await call("jira.issues.search", {
    jql: "project = DEMO",
    fields: ["summary"],
    maxResults: 25,
    nextPageToken: page.nextPageToken,
  });
  await call("jira.issues.get", { issueIdOrKey: "DEMO-1", fields: ["summary", "status"] });
  const created = (await call("jira.issues.create", {
    fields: {
      project: { key: "DEMO" },
      issuetype: { id: "10001" },
      summary: "Review report",
      customfield_10001: 42,
    },
  })) as { key: string };
  await call("jira.comments.add", {
    issueIdOrKey: created.key,
    body: { type: "doc", version: 1, content: [] },
  });
  assert.equal(replies.length, 0);
  assert.ok(requests.every((request) => request.host === "https://api.atlassian.com"));
  const base = `/ex/jira/${cloudId}/rest/api/3`;
  assert.deepEqual(
    requests.map((request) => [request.method, request.path]),
    [
      ["GET", `${base}/project/search?maxResults=25`],
      ["GET", `${base}/field`],
      ["GET", `${base}/issue/createmeta/DEMO/issuetypes`],
      ["GET", `${base}/issue/createmeta/DEMO/issuetypes/10001`],
      ["POST", `${base}/search/jql`],
      ["POST", `${base}/search/jql`],
      ["GET", `${base}/issue/DEMO-1?fields=summary%2Cstatus`],
      ["POST", `${base}/issue`],
      ["POST", `${base}/issue/DEMO-2/comment`],
    ],
  );
  assert.equal(JSON.parse(String(requests[5]!.body)).nextPageToken, "opaque+next/page");
  assert.equal(JSON.parse(String(requests[7]!.body)).fields.customfield_10001, 42);
  assert.ok(
    requests
      .filter((request) => request.method === "POST")
      .every((request) =>
        request.headers?.some(
          ([name, value]) => name === "content-type" && value === "application/json",
        ),
      ),
  );
});

test("Jira rejects HTTP, rate-limit and malformed success envelopes without retries or body leaks", async () => {
  for (const [status, value, code] of [
    [400, { errorMessages: ["private diagnostic"] }, "provider-http-error"],
    [429, { errorMessages: ["secret"] }, "provider-rate-limited"],
    [200, { errorMessages: ["not a search result"] }, "provider-invalid-response"],
  ] as const) {
    let calls = 0;
    const operation = op("jira.issues.search");
    await assert.rejects(
      operation.run({
        input: { jql: "project = DEMO" },
        options: { cloudId },
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(value, status, [["Retry-After", "17"]]);
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === code &&
        !error.message.includes("private") &&
        !error.message.includes("secret"),
    );
    assert.equal(calls, 1);
  }
  assert.equal(
    op("jira.comments.add").input.safeParse({ issueIdOrKey: "DEMO-1", body: "plain text" }).success,
    false,
  );
});

test("Jira site discovery uses only the viewer's OAuth grant and returns granted scopes", async () => {
  const operation = op("jira.sites.list");
  const extensions = new Extensions({ providerPackages: [jiraProvider] });
  const binding = { contractMajor: 1, enabled: true, options: {} };
  for (const [method, expected] of [
    ["static", false],
    ["authorization_code", true],
  ] as const) {
    const definition = {
      ...template.definition,
      authentication: { method },
      id: "jira",
      generation: 1,
    } as Definition;
    assert.equal(extensions.resolve(operation.name, binding, definition).ready, expected);
  }
  assert.equal(operation.options.safeParse({ cloudId }).success, false);
  const value = [
    { id: cloudId, name: "Demo", url: "https://example.atlassian.net", scopes: ["read:jira-work"] },
  ];
  const call = (payload: unknown) =>
    operation.run({
      input: {},
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.host, "https://api.atlassian.com");
          assert.equal(request.path, "/oauth/token/accessible-resources");
          assert.equal(request.method, "GET");
          return response(payload);
        },
      },
    });
  assert.deepEqual(await call(value), value);
  await assert.rejects(
    call({ sites: value }),
    (e: unknown) => e instanceof ServiceError && e.code === "provider-invalid-response",
  );
});
