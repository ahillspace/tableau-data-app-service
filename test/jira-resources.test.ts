import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { jiraProvider } from "../src/extensions/jira/operations.ts";
import { jiraResourceOperations } from "../src/extensions/jira/resources.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/jira-cloud.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "jira-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const cloudId = "11111111-1111-4111-8111-111111111111";
const registry = new Extensions({ providerPackages: [jiraProvider] });
const page = { startAt: 0, maxResults: 50, total: 1, isLast: true };
const doc = { type: "doc", version: 1, content: [] };
const issue = {
  id: "10001",
  key: "DEMO-1",
  fields: { summary: "Example", status: { id: "1", name: "Open" }, private: "secret" },
};
const fixtures: Record<string, { path: string; body: unknown }> = {
  "issues.changelog": {
    path: "/api/3/issue/DEMO-1/changelog",
    body: {
      ...page,
      values: [
        {
          id: "1",
          created: "2026-01-01",
          author: { accountId: "actor", emailAddress: "secret" },
          items: [{ field: "status", fromString: "Open", toString: "Done" }],
        },
      ],
    },
  },
  "comments.list": {
    path: "/api/3/issue/DEMO-1/comment",
    body: { ...page, comments: [{ id: "1", body: doc }] },
  },
  "worklogs.list": {
    path: "/api/3/issue/DEMO-1/worklog",
    body: { ...page, worklogs: [{ id: "1", timeSpentSeconds: 3600, comment: doc }] },
  },
  "projects.versions": {
    path: "/api/3/project/DEMO/version",
    body: { ...page, values: [{ id: "1", name: "v1", released: false }] },
  },
  "issues.links": {
    path: "/api/3/issue/DEMO-1",
    body: {
      id: "1",
      fields: {
        issuelinks: [
          {
            id: "2",
            type: { id: "1", name: "Blocks", inward: "blocked by", outward: "blocks" },
            outwardIssue: issue,
          },
        ],
      },
    },
  },
  "issues.transitions": {
    path: "/api/3/issue/DEMO-1/transitions",
    body: { transitions: [{ id: "1", name: "Done", to: { id: "2", name: "Done" } }] },
  },
  "software.boards.list": {
    path: "/agile/1.0/board",
    body: { ...page, values: [{ id: 1, name: "Board", type: "scrum" }] },
  },
  "software.sprints.list": {
    path: "/agile/1.0/board/1/sprint",
    body: { ...page, values: [{ id: 1, name: "Sprint", state: "active" }] },
  },
  "software.boards.issues": {
    path: "/software/1.0/board/1/issue",
    body: { issues: [issue], isLast: false, nextPageToken: "opaque:next" },
  },
  "software.sprints.issues": {
    path: "/software/1.0/sprint/1/issue",
    body: { issues: [issue], isLast: true, nextPageToken: null },
  },
};
fixtures["issues.changelogs.bulk"] = {
  path: "/api/3/changelog/bulkfetch",
  body: {
    issueChangeLogs: [
      {
        issueId: "10001",
        changeHistories: [
          {
            id: "1",
            created: "2026-01-01T00:00:00Z",
            items: [{ fieldId: "status", fromString: "Open", toString: "Done" }],
            author: { accountId: "actor", emailAddress: "secret" },
          },
        ],
      },
    ],
    nextPageToken: null,
  },
};
fixtures["versions.get"] = {
  path: "/api/3/version/10000",
  body: { id: "10000", name: "Release", released: true },
};
fixtures["software.boards.backlog"] = {
  path: "/software/1.0/board/1/backlog",
  body: { issues: [issue], isLast: true },
};
fixtures["software.boards.sprint-issues"] = {
  path: "/software/1.0/board/1/sprint/1/issue",
  body: { issues: [issue], isLast: true },
};
fixtures["software.boards.versions"] = {
  path: "/agile/1.0/board/1/version",
  body: { ...page, values: [{ id: 10000, name: "Release", released: true }] },
};
function op(name: string) {
  const r = registry.resolve(
    `jira.${name}`,
    { contractMajor: 1, enabled: true, options: { cloudId } },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
for (const descriptor of jiraResourceOperations)
  test(`${descriptor.name} registry gateway route and bounded native envelope`, async () => {
    const name = descriptor.name.slice(5),
      o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({ cloudId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, name === "issues.changelogs.bulk" ? "POST" : "GET");
          const url = destination(definition, req.path, req.host).url;
          assert.equal(url.pathname, `/ex/jira/${cloudId}/rest${fixtures[name]!.path}`);
          if (name.endsWith(".issues")) {
            assert.ok(url.searchParams.get("fields")?.includes("summary"));
            assert.equal(url.searchParams.has("startAt"), false);
          }
          return {
            status: 200,
            headers: [],
            body: Readable.from([JSON.stringify(fixtures[name]!.body)]),
          };
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("secret"), false);
  });
test("Software issue token stays opaque and sprint states use documented comma syntax", async () => {
  for (const [name, extra, key, expected] of [
    ["software.boards.issues", { nextPageToken: "opaque:+&" }, "nextPageToken", "opaque:+&"],
    ["software.sprints.list", { state: ["active", "future"] }, "state", "active,future"],
  ] as const) {
    const o = op(name);
    await o.run({
      input: o.input.parse({ ...(o.example as object), ...extra }),
      options: o.options.parse({ cloudId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          assert.equal(
            new URL(req.path, "https://api.atlassian.com").searchParams.get(key),
            expected,
          );
          return {
            status: 200,
            headers: [],
            body: Readable.from([JSON.stringify(fixtures[name]!.body)]),
          };
        },
      },
    });
  }
});
test("unsafe resource identifiers, large pages and reversed millisecond ranges rejected", () => {
  assert.equal(op("comments.list").input.safeParse({ issueIdOrKey: "../other" }).success, false);
  assert.equal(
    op("comments.list").input.safeParse({ issueIdOrKey: "DEMO-1", maxResults: 101 }).success,
    false,
  );
  assert.equal(
    op("worklogs.list").input.safeParse({
      issueIdOrKey: "DEMO-1",
      startedAfter: 20,
      startedBefore: 10,
    }).success,
    false,
  );
  assert.equal(
    op("software.boards.issues").input.safeParse({ boardId: 1, startAt: 10 }).success,
    false,
  );
});
test("Jira resources fail malformed/permission/throttled responses once without leaking body", async () => {
  const o = op("comments.list");
  for (const [status, body, code] of [
    [200, {}, "provider-invalid-response"],
    [403, { message: "secret" }, "provider-http-error"],
    [429, { message: "secret" }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse({ cloudId }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("secret"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("opt-in Software OAuth template binds all resource reads without changing platform default scopes", () => {
  const oauth = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/jira-software-oauth.json", import.meta.url),
      "utf8",
    ),
  );
  const valid = validateDefinition(
    { ...oauth.definition, id: "jira-software-fixture" },
    { siteIds: new Set() },
  );
  assert.deepEqual(valid.errors, []);
  const def = { ...valid.definition, version: 1, generation: 1 } as ConnectionDefinition;
  for (const operation of jiraResourceOperations)
    assert.ok(
      registry.resolve(
        operation.name,
        { contractMajor: 1, enabled: true, options: { cloudId } },
        def,
      ).ready,
    );
  assert.ok(oauth.definition.scopes.includes("read:sprint:jira-software"));
  assert.ok(oauth.definition.scopes.includes("read:issue-details:jira"));
});
test("bulk changelog body/token/field restrictions and aggregate page bound", async () => {
  const operation = op("issues.changelogs.bulk");
  let sent: unknown;
  const result = await operation.run({
    input: operation.input.parse({
      issueIdsOrKeys: ["DEMO-1"],
      fieldIds: ["status"],
      nextPageToken: "opaque:+&",
      maxResults: 1,
    }),
    options: operation.options.parse({ cloudId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        sent = JSON.parse(req.body as string);
        return {
          status: 200,
          headers: [],
          body: Readable.from([JSON.stringify(fixtures["issues.changelogs.bulk"]!.body)]),
        };
      },
    },
  });
  operation.output.parse(result);
  assert.deepEqual(sent, {
    issueIdsOrKeys: ["DEMO-1"],
    fieldIds: ["status"],
    nextPageToken: "opaque:+&",
    maxResults: 1,
  });
  assert.equal(
    operation.input.safeParse({ issueIdsOrKeys: ["DEMO-1"], fieldIds: ["status", "status"] })
      .success,
    false,
  );
  assert.equal(
    operation.input.safeParse({ issueIdsOrKeys: Array(101).fill("DEMO-1") }).success,
    false,
  );
  await assert.rejects(() =>
    operation.run({
      input: operation.input.parse({ issueIdsOrKeys: ["DEMO-1"], maxResults: 1 }),
      options: operation.options.parse({ cloudId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return {
            status: 200,
            headers: [],
            body: Readable.from([
              JSON.stringify({
                issueChangeLogs: [
                  {
                    issueId: "1",
                    changeHistories: [
                      { id: "1", created: "2026-01-01", items: [] },
                      { id: "2", created: "2026-01-01", items: [] },
                    ],
                  },
                ],
              }),
            ]),
          };
        },
      },
    }),
  );
});
