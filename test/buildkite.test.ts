import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/buildkite.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { OutgoingRequest } from "../src/connections/types.ts";
import { buildkiteProvider } from "../src/extensions/buildkite/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const id = "11111111-1111-4111-8111-111111111111";
const base = "/organizations/example/pipelines/ci";
const op = (name: string) =>
  buildkiteProvider.operations.find((o) => o.name === `buildkite.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ organization: "example", pipeline: "ci" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls++;
          inspect?.(r);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Buildkite token template and seven reporting contracts are discoverable", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [buildkiteProvider] });
  assert.equal(buildkiteProvider.operations.length, 7);
  for (const o of buildkiteProvider.operations) o.input.parse(o.example);
  const r = {
    method: "GET",
    target: "/v2/organizations/example/pipelines/ci",
    headers: [],
  } as unknown as OutgoingRequest;
  placeCredential(r, { kind: "bearer" }, { input: { kind: "token", value: "synthetic" } });
  assert.deepEqual(r.headers, [["authorization", "Bearer synthetic"]]);
});
test("pipeline projection strips repository credentials, webhook keys, environment and steps", async () => {
  assert.deepEqual(
    await run(
      "pipeline.get",
      {},
      {
        id,
        name: "CI",
        slug: "ci",
        running_builds_count: 1,
        repository: "https://user:secret@host/repo",
        provider: { webhook_url: "secret" },
        env: { key: "secret" },
        steps: [{ command: "secret" }],
      },
      (r) => {
        assert.equal(r.host, "https://api.buildkite.com/v2");
        assert.equal(r.method, "GET");
        assert.equal(r.path, base);
      },
    ),
    { data: { id, name: "CI", slug: "ci", running_builds_count: 1 } },
  );
});
test("build reporting preserves IDs/native states and numeric filters, excluding nested job and pipeline data", async () => {
  const row = {
    id,
    number: 12,
    state: "failing",
    commit: "abcdef",
    branch: "main",
    job_state_counts: { passed: 3, failed: 1 },
  };
  assert.deepEqual(
    await run(
      "builds.list",
      {
        state: ["failed", "failing"],
        branch: "main",
        created_from: "2026-11-01T00:00:00Z",
        created_to: "2026-11-02T00:00:00Z",
      },
      [
        {
          ...row,
          env: { secret: "x" },
          meta_data: { private: "x" },
          creator: { email: "private" },
          jobs: [{ command: "secret" }],
        },
      ],
      (r) => {
        const q = new URL(r.path, "https://api.buildkite.com").searchParams;
        assert.deepEqual(q.getAll("state[]"), ["failed", "failing"]);
        assert.equal(q.get("exclude_jobs"), "true");
        assert.equal(q.get("exclude_pipeline"), "true");
        assert.equal(q.get("created_from"), "2026-11-01T00:00:00Z");
      },
    ),
    { items: [row], pagination: { nextPage: null, nextCursor: null } },
  );
  assert.deepEqual(
    await run("builds.get", { buildNumber: 12 }, row, (r) =>
      assert.ok(r.path.startsWith(`${base}/builds/12?`)),
    ),
    { data: row },
  );
});
test("current jobs endpoint uses body cursor links and explicit retry/state filters", async () => {
  const row = {
    id,
    type: "script",
    state: "running",
    promised_exit_status: 2,
    promised_exit_status_at: "2026-11-24T00:00:00Z",
    concurrency_wait_time_ms: 500,
    retried: false,
  };
  const link = `https://api.buildkite.com/v2${base}/builds/12/jobs?after=opaque%2Bnext&per_page=30&include_retried_jobs=false&state%5B%5D=failed`;
  assert.deepEqual(
    await run(
      "jobs.list",
      { buildNumber: 12, state: ["failed"], include_retried_jobs: false },
      {
        items: [
          { ...row, command: "secret", log_url: "secret", agent: { access_token: "secret" } },
        ],
        links: { next: link },
      },
      (r) => {
        const q = new URL(r.path, "https://api.buildkite.com").searchParams;
        assert.equal(q.get("include_retried_jobs"), "false");
        assert.equal(q.get("state[]"), "failed");
      },
    ),
    { items: [row], pagination: { nextPage: null, nextCursor: "opaque+next" } },
  );
  await run("jobs.list", { buildNumber: 12, after: "opaque+next" }, { items: [], links: {} }, (r) =>
    assert.equal(
      new URL(r.path, "https://api.buildkite.com").searchParams.get("after"),
      "opaque+next",
    ),
  );
  assert.deepEqual(
    await run("jobs.get", { buildNumber: 12, jobId: id }, row, (r) =>
      assert.equal(r.path, `${base}/builds/12/jobs/${id}`),
    ),
    { data: row },
  );
});
test("artifact metadata uses fixed build/job paths and never exposes download URLs", async () => {
  const row = { id, job_id: id, state: "expired", path: "results.xml", file_size: 100 };
  for (const name of ["artifacts.list", "jobs.artifacts"]) {
    assert.deepEqual(
      await run(name, { buildNumber: 12, ...(name === "jobs.artifacts" ? { jobId: id } : {}) }, [
        {
          ...row,
          download_url: "https://signed.test/key",
          url: "https://api.buildkite.com/private",
          uploader: { email: "private" },
        },
      ]),
      { items: [row], pagination: { nextPage: null, nextCursor: null } },
    );
  }
});
test("offset and cursor continuation constrain same pipeline/path/filter and never follow URLs", async () => {
  const link = `https://api.buildkite.com/v2${base}/builds?page=2&per_page=30&exclude_jobs=true&exclude_pipeline=true`;
  assert.deepEqual(
    await run("builds.list", {}, [], undefined, 200, [["Link", `<${link}>; rel="next"`]]),
    { items: [], pagination: { nextPage: 2, nextCursor: null } },
  );
  for (const url of [
    link.replace("api.buildkite.com", "evil.test"),
    link.replace("/ci/", "/other/"),
    link + "&api_key=secret",
    link.replace("page=2", "page=3"),
    link.replace("per_page=30", "per_page=31"),
  ])
    await assert.rejects(
      run("builds.list", {}, [], undefined, 200, [["Link", `<${url}>; rel="next"`]]),
      { code: "buildkite-invalid-response" },
    );
  await assert.rejects(
    run(
      "jobs.list",
      { buildNumber: 12, after: "same" },
      {
        items: [],
        links: { next: `https://api.buildkite.com/v2${base}/builds/12/jobs?after=same` },
      },
    ),
    { code: "buildkite-invalid-response" },
  );
});
test("both documented relative rate resets contribute safe waits and no request is replayed", async () => {
  await assert.rejects(
    run("builds.list", {}, "ignored", undefined, 429, [
      ["RateLimit-Reset", "12"],
      ["RateLimit-User-Reset", "35"],
      ["Retry-After", "20"],
    ]),
    { code: "buildkite-rate-limited", retryAfterSeconds: 35 },
  );
  await assert.rejects(
    run("builds.list", {}, "ignored", undefined, 429, [
      ["RateLimit-Reset", "1.5"],
      ["RateLimit-User-Reset", "999999999999999999999"],
    ]),
    (e) => {
      assert.equal((e as any).retryAfterSeconds, undefined);
      return true;
    },
  );
  await assert.rejects(
    run("builds.get", { buildNumber: 12 }, { message: "private" }, undefined, 404),
    { code: "buildkite-http-error", upstreamStatus: 404 },
  );
  await assert.rejects(run("jobs.list", { buildNumber: 12 }, []), {
    code: "buildkite-invalid-response",
  });
});
test("caller input cannot select organisations or pipelines, transport authority or log scopes", () => {
  for (const input of [
    { organization: "other" },
    { pipeline: "other" },
    { url: "https://evil.test" },
    { state: ["finished"] },
  ])
    assert.equal(op("jobs.list").input.safeParse({ buildNumber: 1, ...input }).success, false);
  assert.equal(
    op("builds.list").input.safeParse({
      created_from: "2026-11-02T00:00:00Z",
      created_to: "2026-11-01T00:00:00Z",
    }).success,
    false,
  );
  assert.equal(
    op("builds.list").options.safeParse({ organization: "../other", pipeline: "ci" }).success,
    false,
  );
});
