import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { linearAnalyticsOperations } from "../src/extensions/linear/analytics.ts";

const pageInfo = { hasNextPage: true, endCursor: "opaque" };
const issue = {
  id: "entity-id",
  identifier: "ENG-1",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-02",
  estimate: 3,
  state: { id: "S", name: "In progress", type: "started" },
  ...Object.fromEntries(
    [
      "startedAt",
      "completedAt",
      "canceledAt",
      "startedTriageAt",
      "triagedAt",
      "slaStartedAt",
      "slaBreachesAt",
      "slaHighRiskAt",
      "slaMediumRiskAt",
      "slaType",
    ].map((k) => [k, null]),
  ),
};
const fixtures: Record<string, unknown> = {
  "issues.sla": { issue },
  "issues.state-history": {
    issue: {
      id: "entity-id",
      identifier: "ENG-1",
      stateHistory: {
        nodes: [{ id: "span", stateId: "S", startedAt: "2026-01-01", endedAt: null, state: null }],
        pageInfo,
      },
    },
  },
  "projects.health": {
    project: {
      id: "entity-id",
      name: "Launch",
      health: "onTrack",
      healthUpdatedAt: null,
      progress: 0.5,
      scope: 20,
      startedAt: null,
      completedAt: null,
      canceledAt: null,
      targetDate: null,
      status: { id: "S", name: "Started", type: "started" },
    },
  },
  "issues.customer-requests": {
    customerNeeds: {
      nodes: [
        {
          id: "N",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          archivedAt: null,
          priority: 1,
          issue: { id: "entity-id", identifier: "ENG-1" },
          project: null,
          customer: { id: "C" },
          body: "private",
        },
      ],
      pageInfo,
    },
  },
};
async function run(
  name: string,
  body: unknown,
  input: { id: string; first?: number } = { id: "entity-id" },
  status = 200,
  queries: string[] = [],
) {
  const op = linearAnalyticsOperations.find((o) => o.name === `linear.${name}`)!;
  return op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.linear.app");
        assert.equal(r.path, "/graphql");
        assert.equal(r.method, "POST");
        const request = JSON.parse(r.body as string);
        assert.equal(request.variables.id, input.id);
        queries.push(request.query);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  }) as Promise<any>;
}
test("Linear four analytics documents return bounded typed projections", async () => {
  for (const [name, data] of Object.entries(fixtures)) {
    const r = await run(name, { data });
    assert.equal(r.outcome, "success");
    assert.doesNotMatch(JSON.stringify(r), /private/);
  }
  assert.equal((await run("issues.sla", { data: fixtures["issues.sla"] })).data.issue.estimate, 3);
});
test("Linear issue roots bind by canonical ID or issue identifier", async () => {
  const uuid = "2c75cdcb-910c-4753-849b-605f6e055ec8";
  for (const name of ["issues.sla", "issues.state-history"]) {
    const fixture = fixtures[name] as { issue: typeof issue };
    const data = { issue: { ...fixture.issue, id: uuid } };
    for (const id of [uuid, issue.identifier])
      assert.equal((await run(name, { data }, { id })).data.issue.id, uuid);
    await assert.rejects(run(name, { data }, { id: "ENG-2" }), {
      code: "linear-analytics-binding-mismatch",
    });
  }
  await assert.rejects(
    run(
      "issues.customer-requests",
      { data: fixtures["issues.customer-requests"] },
      { id: issue.identifier },
    ),
    { code: "linear-analytics-binding-mismatch" },
  );
});
test("Linear analytics preserves null/unavailable, partial and safe errors", async () => {
  assert.equal((await run("issues.sla", { data: { issue: null } })).outcome, "unavailable");
  assert.equal((await run("issues.sla", { errors: [{ message: "private" }] })).outcome, "error");
  const r = await run("issues.sla", {
    data: fixtures["issues.sla"],
    errors: [{ message: "private", extensions: { code: "FORBIDDEN" } }],
  });
  assert.equal(r.outcome, "partial");
  assert.doesNotMatch(JSON.stringify(r), /private/);
  assert.equal(
    (
      await run(
        "issues.sla",
        { errors: [{ message: "limit", extensions: { code: "RATELIMITED" } }] },
        undefined,
        400,
      )
    ).errors[0].code,
    "RATELIMITED",
  );
});
test("Linear analytics rejects wrong identities, malformed roots and connection overflow", async () => {
  await assert.rejects(run("issues.sla", { data: { issue: { ...issue, id: "another" } } }));
  await assert.rejects(run("issues.sla", { data: {} }));
  const data = structuredClone(fixtures["issues.customer-requests"]) as any;
  data.customerNeeds.nodes.push(data.customerNeeds.nodes[0]);
  await assert.rejects(run("issues.customer-requests", { data }, { id: "entity-id", first: 1 }));
  data.customerNeeds.nodes[0].issue.id = "other";
  await assert.rejects(run("issues.customer-requests", { data }));
});

test("Linear customer-request projections retain linked project names and omit customer content", async () => {
  for (const project of [null, { id: "P", name: "Launch" }]) {
    const data = structuredClone(fixtures["issues.customer-requests"]) as any;
    const node = data.customerNeeds.nodes[0];
    node.project = project;
    node.customer = { id: "C", name: "private", email: "private" };
    node.content = "private";
    node.url = "private";
    node.attachment = { url: "private" };
    const queries: string[] = [];
    const result = await run("issues.customer-requests", { data }, undefined, 200, queries);
    assert.equal(result.outcome, "success");
    assert.deepEqual(result.data.customerNeeds.nodes, [
      {
        id: "N",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
        archivedAt: null,
        priority: 1,
        issue: { id: "entity-id", identifier: "ENG-1" },
        project,
        customer: { id: "C" },
      },
    ]);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /issue\{id identifier\} project\{id name\} customer\{id\}/);
    assert.doesNotMatch(queries[0]!, /\b(body|content|email|url|attachment)\b/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  const data = structuredClone(fixtures["issues.customer-requests"]) as any;
  data.customerNeeds.nodes[0].project = { id: "P" };
  await assert.rejects(run("issues.customer-requests", { data }), {
    code: "linear-analytics-invalid-response",
  });
});
