import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/circleci.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { circleciProvider } from "../src/extensions/circleci/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const projectId = "11111111-1111-4111-8111-111111111111",
  id = "22222222-2222-4222-8222-222222222222",
  other = "33333333-3333-4333-8333-333333333333";
const op = (name: string) =>
  circleciProvider.operations.find((o) => o.name === `circleci.${name}`)!;
async function run(
  name: string,
  input: unknown,
  bodies: unknown[],
  requests: ProviderRequest[] = [],
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse({ projectId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        assert.ok(bodies.length);
        return { status, headers, body: Readable.from([JSON.stringify(bodies.shift())]) };
      },
    },
  });
}
const parent = { data: { id, references: { project: { id: projectId } } } };
const runRow = {
  id,
  attributes: {
    number: 1,
    created_at: "2026-11-24T00:00:00Z",
    phase: "ended",
    current_outcome: "succeeded",
  },
  references: { project: { id: projectId }, pipeline: { id } },
};
const workflow = {
  id,
  attributes: { name: "CI", phase: "ended", current_outcome: "succeeded" },
  references: { project: { id: projectId }, run: { id } },
};
const job = {
  id,
  attributes: { name: "test", type: "build", phase: "ended", outcome: "succeeded" },
  references: { project: { id: projectId }, workflow: { id } },
};
test("CircleCI v3 bearer template and ten operations discover cleanly", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [circleciProvider] });
  assert.equal(circleciProvider.operations.length, 10);
  for (const o of circleciProvider.operations) o.input.parse(o.example);
  assert.deepEqual(template.definition.apiHosts, ["https://circleci.com/api/v3"]);
  assert.deepEqual(template.definition.credentialPlacement, { kind: "bearer" });
});
test("project and pipeline v3 typed metadata exclude config secrets and remote URLs", async () => {
  assert.deepEqual(
    await run("project.get", {}, [
      {
        data: {
          id: projectId,
          attributes: { name: "Project", is_followed: true },
          references: { org: { id } },
          secret: "omit",
        },
      },
    ]),
    {
      data: {
        id: projectId,
        attributes: { name: "Project", is_followed: true },
        references: { org: { id } },
      },
    },
  );
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "pipelines.list",
      {},
      [{ data: [{ id, attributes: { private: "omit" } }] }],
      captures,
    ),
    { data: [{ id }], nextCursor: null },
  );
  assert.equal(
    new URL(captures[0]!.path, "https://circleci.com").searchParams.get("filter[project_id]"),
    projectId,
  );
  const pipeline = {
    id,
    attributes: {
      name: "Default",
      config: {
        file_path: ".circleci/config.yml",
        file_type: "yaml",
        type: "vcs",
        value: "secret",
      },
    },
    references: { project: { id: projectId } },
  };
  const result = await run("pipelines.get", { id }, [{ data: pipeline }]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});
test("run list uses bounded opaque cursors and safe outcomes/commit identity", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "runs.list",
      { cursor: "opaque+token", limit: 10 },
      [
        {
          data: [
            { ...runRow, attributes: { ...runRow.attributes, errors: [{ message: "secret" }] } },
          ],
          page: { next: "next", prev: null },
        },
      ],
      captures,
    ),
    { data: [runRow], nextCursor: "next" },
  );
  assert.equal(captures[0]?.host, "https://circleci.com/api/v3");
  assert.equal(captures[0]?.method, "GET");
  const q = new URL(captures[0]!.path, "https://circleci.com").searchParams;
  assert.equal(q.get("page[cursor]"), "opaque+token");
  assert.equal(q.get("page[limit]"), "10");
  assert.equal(q.get("filter[project_id]"), projectId);
  assert.deepEqual(await run("runs.get", { id }, [{ data: runRow }]), { data: runRow });
});
test("workflow/job collections verify project ancestry before accessing child metadata", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "workflows.list",
      { runId: id },
      [parent, { data: [workflow], page: { next: null } }],
      captures,
    ),
    { data: [workflow], nextCursor: null },
  );
  assert.equal(captures.length, 2);
  assert.equal(captures[0]?.path, `/runs/${id}`);
  assert.equal(
    new URL(captures[1]!.path, "https://circleci.com").searchParams.get("filter[run_id]"),
    id,
  );
  assert.deepEqual(await run("workflows.get", { id }, [{ data: workflow }]), { data: workflow });
  assert.deepEqual(await run("jobs.list", { workflowId: id }, [parent, { data: [job] }]), {
    data: [job],
    nextCursor: null,
  });
  assert.deepEqual(
    await run("jobs.get", { id }, [
      {
        data: {
          ...job,
          attributes: {
            ...job.attributes,
            parallel_executions: [{ steps: [{ command: "secret" }] }],
            warnings: [{ message: "secret" }],
          },
        },
      },
    ]),
    { data: job },
  );
});
test("artifact metadata strips every download URL after parent binding", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "jobs.artifacts",
      { jobId: id },
      [
        parent,
        {
          data: [
            {
              attributes: {
                execution: 0,
                path: "test-results.xml",
                url: "https://private-download.test/token",
              },
            },
          ],
        },
      ],
      captures,
    ),
    { data: [{ attributes: { execution: 0, path: "test-results.xml" } }], nextCursor: null },
  );
  assert.equal(captures[0]?.path, `/jobs/${id}`);
  assert.equal(captures[1]?.path, `/jobs/${id}/artifacts`);
});
test("cross-project IDs stop before child reads, malformed paging and errors fail closed", async () => {
  const captures: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "jobs.artifacts",
      { jobId: id },
      [{ data: { references: { project: { id: other } } } }],
      captures,
    ),
    { code: "circleci-project-mismatch" },
  );
  assert.equal(captures.length, 1);
  await assert.rejects(
    run("runs.get", { id }, [
      { data: { ...runRow, references: { ...runRow.references, project: { id: other } } } },
    ]),
    { code: "circleci-project-mismatch" },
  );
  await assert.rejects(run("runs.list", {}, [{ data: [] }]), { code: "circleci-invalid-response" });
  await assert.rejects(
    run("runs.list", { cursor: "same" }, [{ data: [], page: { next: "same" } }]),
    { code: "circleci-invalid-response" },
  );
  const rate: ProviderRequest[] = [];
  await assert.rejects(run("runs.list", {}, ["ignored"], rate, 429, [["Retry-After", "17"]]), {
    code: "circleci-rate-limited",
    retryAfterSeconds: 17,
  });
  assert.equal(rate.length, 1);
  await assert.rejects(run("runs.list", {}, [{}], [], 403), {
    code: "circleci-http-error",
    upstreamStatus: 403,
  });
  assert.equal(op("runs.list").input.safeParse({ projectId: other }).success, false);
  assert.equal(op("runs.list").input.safeParse({ limit: 21 }).success, false);
});
