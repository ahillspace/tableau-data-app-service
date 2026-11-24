import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/microsoft-planner.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { microsoftPlannerProvider } from "../src/extensions/microsoft-planner/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const planId = "plan_opaque-id";
const tasks = [0, 50, 100].map((percentComplete, index) => ({
  id: `task-${index}`,
  planId,
  bucketId: "bucket-1",
  title: "Report action",
  percentComplete,
  priority: 5,
  referenceCount: 1,
  assignments: { privateUser: { email: "private" } },
  completedBy: { user: { displayName: "private" } },
  "@odata.etag": "W/etag",
}));
const op = (name: string) =>
  microsoftPlannerProvider.operations.find((o) => o.name === `microsoft-planner.${name}`)!;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ planId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "5"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Planner four read operations and delegated Tasks.Read preset use a bounded subtree", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [microsoftPlannerProvider] });
  assert.equal(microsoftPlannerProvider.operations.length, 4);
  assert.deepEqual(template.definition.apiHosts, ["https://graph.microsoft.com/v1.0/planner"]);
  assert.deepEqual(template.definition.scopes, [
    "offline_access",
    "https://graph.microsoft.com/Tasks.Read",
  ]);
  for (const operation of microsoftPlannerProvider.operations) {
    operation.input.parse(operation.example);
    assert.equal(operation.input.safeParse({ planId: "other" }).success, false);
    assert.equal(operation.options.safeParse({ planId: "../other" }).success, false);
  }
});
test("Planner fixed plan and child resources preserve progress/versions without personnel details or links", async () => {
  const result = await run("plan.get", {
    id: planId,
    title: "Report plan",
    container: { containerId: "group-1", type: "group", url: "https://private.invalid" },
    owner: "legacy",
    createdBy: { user: { displayName: "private" } },
  });
  assert.deepEqual(result, {
    id: planId,
    title: "Report plan",
    container: { containerId: "group-1", type: "group" },
  });
  const captures: ProviderRequest[] = [];
  const page = await run("tasks.list", { value: tasks }, {}, captures);
  assert.ok(!JSON.stringify(page).includes("private"));
  assert.equal(captures[0]?.host, "https://graph.microsoft.com/v1.0/planner");
  assert.equal(captures[0]?.path, `/plans/${planId}/tasks`);
  assert.equal(captures[0]?.method, "GET");
  assert.deepEqual(
    await run("buckets.list", {
      value: [{ id: "bucket-1", name: "This week", planId, orderHint: "!", extra: "private" }],
    }),
    { value: [{ id: "bucket-1", name: "This week", planId, orderHint: "!" }], next: null },
  );
  await assert.rejects(run("tasks.list", { value: [{ ...tasks[0], planId: "other" }] }));
});
test("Planner summaries declare complete plan only without prior or future pages", async () => {
  const next = `https://graph.microsoft.com/v1.0/planner/plans/${planId}/tasks?$skiptoken=opaque`;
  assert.deepEqual(await run("progress.get", { value: tasks }), {
    planId,
    observedTasks: 3,
    notStarted: 1,
    inProgress: 1,
    completed: 1,
    next: null,
    coverage: "complete-plan",
  });
  assert.equal(
    ((await run("progress.get", { value: tasks, "@odata.nextLink": next })) as { coverage: string })
      .coverage,
    "one-page",
  );
  assert.equal(
    ((await run("progress.get", { value: tasks }, { cursor: next })) as { coverage: string })
      .coverage,
    "one-page",
  );
  assert.equal(
    ((await run("progress.get", { value: [] })) as { observedTasks: number }).observedTasks,
    0,
  );
});
test("Planner cursor validation rejects cross-plan and external continuation; rates never replay", async () => {
  for (const cursor of [
    `https://evil.invalid/v1.0/planner/plans/${planId}/tasks?$skiptoken=x`,
    `https://graph.microsoft.com/v1.0/planner/plans/other/tasks?$skiptoken=x`,
  ])
    await assert.rejects(run("tasks.list", { value: [] }, { cursor }));
  for (const status of [403, 404, 429])
    await assert.rejects(
      run("tasks.list", { error: { message: "private" } }, {}, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 5),
    );
});
