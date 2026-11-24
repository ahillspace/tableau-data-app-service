import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { jiraServiceManagementOperations } from "../src/extensions/jira/jsm.ts";

const fixtures: Record<string, unknown> = {
  "desks.list": { id: "1", projectKey: "HELP" },
  "request-types.list": { id: "2", name: "Help", serviceDeskId: "1" },
  "requests.list": {
    issueId: "3",
    issueKey: "HELP-1",
    serviceDeskId: "1",
    reporter: { emailAddress: "private" },
    requestFieldValues: [{ value: "private" }],
  },
  "requests.slas": {
    id: "4",
    name: "Response",
    completedCycles: [
      { breached: true, goalDuration: { millis: 1000 }, remainingTime: { millis: -500 } },
    ],
    ongoingCycle: { paused: true, withinCalendarHours: false },
  },
  "queues.list": { id: "5", name: "Open", issueCount: 2, jql: "private" },
  "queues.issues": {
    id: "3",
    key: "HELP-1",
    fields: { summary: "Help", description: "private", status: { name: "Open" } },
  },
};
async function run(name: string, body: unknown, input: unknown = {}, status = 200) {
  const op = jiraServiceManagementOperations.find((o) => o.name === `jira.jsm.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({
      cloudId: "11111111-1111-4111-8111-111111111111",
      serviceDeskId: "1",
      issueIdOrKey: "HELP-1",
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.atlassian.com");
        assert.equal(r.method, "GET");
        path = r.path;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { result: result as any, path };
}
const envelope = (row: unknown) => ({
  size: 1,
  start: 0,
  limit: 50,
  isLastPage: false,
  values: [row],
  _links: { next: "https://evil.invalid" },
});
test("JSM six official read routes preserve one page and metadata projections", async () => {
  for (const [name, row] of Object.entries(fixtures)) {
    const { result, path } = await run(
      name,
      envelope(row),
      name === "queues.issues" ? { queueId: "5" } : {},
    );
    assert.match(path, /\/rest\/servicedeskapi\//);
    assert.equal(result.nextStart, 1);
    assert.doesNotMatch(JSON.stringify(result), /private|evil/);
    if (name === "requests.slas") assert.match(path, /request\/HELP-1\/sla/);
    if (name === "queues.issues") assert.match(path, /servicedesk\/1\/queue\/5\/issue/);
  }
});
test("JSM preserves negative remaining SLA millis and paused/calendar state", async () => {
  const r = (await run("requests.slas", envelope(fixtures["requests.slas"]))).result.result
    .values[0];
  assert.equal(r.completedCycles[0].remainingTime.millis, -500);
  assert.equal(r.ongoingCycle.paused, true);
  assert.equal(r.ongoingCycle.withinCalendarHours, false);
});
test("JSM rejects changed page, desk, invalid ownership and malformed response", async () => {
  await assert.rejects(run("desks.list", { ...envelope(fixtures["desks.list"]), start: 1 }));
  await assert.rejects(
    run("requests.list", envelope({ issueId: "3", issueKey: "OTHER-1", serviceDeskId: "9" })),
  );
  await assert.rejects(
    run("desks.list", { size: 0, start: 0, limit: 50, isLastPage: false, values: [] }),
  );
  await assert.rejects(run("desks.list", { message: "private" }, {}, 429));
  assert.equal(
    jiraServiceManagementOperations[2]!.input.safeParse({
      requestOwnership: "ORGANIZATION_REQUESTS",
    }).success,
    false,
  );
  assert.equal(
    jiraServiceManagementOperations[3]!.input.safeParse({ issueIdOrKey: "OTHER-1" }).success,
    false,
  );
});
