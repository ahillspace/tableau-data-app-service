import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { githubApiVersion, githubProvider } from "../src/extensions/github/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const repo = { owner: "octocat", repo: "Hello-World" };
function operation(name: string) {
  const value = githubProvider.operations.find((o) => o.name === `github.${name}`);
  assert.ok(value, name);
  return value;
}
async function run(
  name: string,
  input: Record<string, unknown>,
  data: unknown,
  inspect?: (r: ProviderRequest) => void,
  headers: [string, string][] = [],
  status = 200,
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse({ ...repo, ...input }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.host, "https://api.github.com");
        assert.equal(request.method, "GET");
        assert.equal(
          request.headers?.find(([k]) => k === "x-github-api-version")?.[1],
          githubApiVersion,
        );
        assert.equal(
          request.headers?.find(([k]) => k === "accept")?.[1],
          "application/vnd.github+json",
        );
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(data)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
const commit = {
  sha: "abc",
  commit: {
    message: "Ship dashboard",
    author: { name: "Developer", date: "2026-11-01T00:00:00Z", email: "hidden" },
    verification: { payload: "hidden", signature: "hidden" },
  },
  parents: [{ sha: "parent" }],
  author: { id: 1, login: "developer", email: "hidden" },
};
const file = {
  filename: "src/app.ts",
  status: "modified",
  additions: 5,
  deletions: 2,
  changes: 7,
  patch: "hidden",
  raw_url: "hidden",
  blob_url: "hidden",
};

test("GitHub reporting additions expose exactly documented strict read ids", () => {
  const ids = [
    "actions.workflow",
    "actions.workflow-runs",
    "actions.run-attempt",
    "actions.attempt-jobs",
    "actions.artifacts",
    "actions.run-artifacts",
    "actions.artifact",
    "releases.assets",
    "deployments.list",
    "deployments.get",
    "deployments.statuses",
    "deployments.status",
    "environments.list",
    "environments.get",
    "checks.suites",
    "checks.suite",
    "checks.suite-runs",
    "statuses.list",
    "commits.list",
    "commits.get",
    "commits.compare",
  ];
  assert.equal(githubProvider.operations.length, 54);
  for (const id of ids) {
    const op = operation(id);
    assert.ok(op.input.safeParse(op.example).success, id);
    for (const key of ["token", "host", "headers", "command", "method", "body"])
      assert.equal(
        op.input.safeParse({ ...(op.example as object), [key]: "hidden" }).success,
        false,
        id + key,
      );
  }
  assert.equal(
    operation("commits.compare").input.safeParse({ ...repo, base: "main...other", head: "main" })
      .success,
    false,
  );
  assert.equal(
    operation("environments.get").input.safeParse({ ...repo, environment_name: ".." }).success,
    false,
  );
});

test("GitHub workflow identity and filtered runs encode filenames and preserve run attempt joins", async () => {
  await run(
    "actions.workflow",
    { workflow_id: "CI build.yml" },
    { id: 12, name: "CI", path: ".github/workflows/CI build.yml", state: "active" },
    (r) => assert.equal(r.path, "/repos/octocat/Hello-World/actions/workflows/CI%20build.yml"),
  );
  const result = await run(
    "actions.workflow-runs",
    {
      workflow_id: 12,
      page: 2,
      per_page: 10,
      branch: "feature/report",
      status: "success",
      created: "2026-11-01..2026-11-24",
      exclude_pull_requests: true,
    },
    {
      total_count: 15,
      workflow_runs: [
        {
          id: 40,
          workflow_id: 12,
          run_number: 9,
          run_attempt: 2,
          status: null,
          conclusion: "success",
          head_sha: "abc",
          logs_url: "hidden",
          repository: { temp_clone_token: "hidden" },
        },
      ],
    },
    (r) => {
      const u = new URL(r.path, "https://api.github.com");
      assert.equal(u.pathname, "/repos/octocat/Hello-World/actions/workflows/12/runs");
      assert.equal(u.searchParams.get("branch"), "feature/report");
      assert.equal(u.searchParams.get("created"), "2026-11-01..2026-11-24");
      assert.equal(u.searchParams.get("exclude_pull_requests"), "true");
    },
  );
  assert.equal((result as any).data.workflow_runs[0].run_attempt, 2);
  assert.equal((result as any).data.workflow_runs[0].status, null);
  assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("GitHub attempt jobs isolate retry attempts and preserve ordered steps and null completion", async () => {
  await run(
    "actions.run-attempt",
    { run_id: 40, attempt_number: 2 },
    { id: 40, run_attempt: 2, status: "in_progress", conclusion: null },
    (r) => assert.equal(r.path, "/repos/octocat/Hello-World/actions/runs/40/attempts/2"),
  );
  const result = await run(
    "actions.attempt-jobs",
    { run_id: 40, attempt_number: 2, page: 1, per_page: 1 },
    {
      total_count: 2,
      jobs: [
        {
          id: 50,
          run_id: 40,
          run_attempt: 2,
          name: "test",
          status: "in_progress",
          html_url: null,
          conclusion: null,
          completed_at: null,
          runner_id: 0,
          runner_name: null,
          labels: ["ubuntu-latest"],
          steps: [
            { number: 1, name: "Install", status: "completed", conclusion: "success" },
            { number: 2, name: "Test", status: "in_progress", conclusion: null },
          ],
          logs_url: "hidden",
        },
      ],
    },
    (r) => assert.match(r.path, /\/attempts\/2\/jobs\?page=1&per_page=1$/),
    [
      [
        "Link",
        '<https://api.github.com/repos/octocat/Hello-World/actions/runs/40/attempts/2/jobs?page=2&per_page=1>; rel="next"',
      ],
    ],
  );
  assert.equal((result as any).pagination.nextPage, 2);
  assert.equal((result as any).data.jobs[0].steps[1].number, 2);
  assert.equal((result as any).data.jobs[0].completed_at, null);
  assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("GitHub artifact repository/run/detail reads preserve expiry and digests without binary links", async () => {
  const artifact = {
    id: 70,
    name: "test-results",
    size_in_bytes: 400,
    expired: false,
    digest: "sha256:abc",
    created_at: null,
    expires_at: "2026-12-01T00:00:00Z",
    workflow_run: { id: 40, head_sha: "abc", head_branch: "main" },
    archive_download_url: "hidden",
    url: "hidden",
  };
  for (const [name, input, body, path] of [
    [
      "actions.artifacts",
      { name: "test-results", page: 2 },
      { total_count: 3, artifacts: [artifact] },
      "/actions/artifacts",
    ],
    [
      "actions.run-artifacts",
      { run_id: 40, name: "test-results", direction: "desc" },
      { total_count: 3, artifacts: [artifact] },
      "/actions/runs/40/artifacts",
    ],
    ["actions.artifact", { artifact_id: 70 }, artifact, "/actions/artifacts/70"],
  ] as const) {
    const result = await run(name, input, body, (r) =>
      assert.ok(r.path.split("?")[0]?.endsWith(path)),
    );
    assert.ok(JSON.stringify(result).includes("sha256:abc"));
    assert.ok(!JSON.stringify(result).includes("hidden"));
  }
});

test("GitHub release asset metadata paginates separately from release details", async () => {
  const result = await run(
    "releases.assets",
    { release_id: 12, per_page: 1 },
    { bad: "shape" },
  ).then(
    () => null,
    (error) => error,
  );
  assert.equal(result.code, "provider-invalid-response");
  const good = await run(
    "releases.assets",
    { release_id: 12, page: 1, per_page: 1 },
    [
      {
        id: 80,
        name: "dashboard.zip",
        label: null,
        size: 100,
        digest: null,
        download_count: 0,
        state: "uploaded",
        browser_download_url: "hidden",
        url: "hidden",
      },
    ],
    (r) => assert.equal(r.path, "/repos/octocat/Hello-World/releases/12/assets?page=1&per_page=1"),
    [
      [
        "link",
        '<https://api.github.com/repos/octocat/Hello-World/releases/12/assets?page=2>; rel="next"',
      ],
    ],
  );
  assert.equal((good as any).data[0].download_count, 0);
  assert.equal((good as any).pagination.nextPage, 2);
  assert.ok(!JSON.stringify(good).includes("hidden"));
});

test("GitHub deployment inventory and status history retain identities and chronology without arbitrary payloads or external URLs", async () => {
  const deployment = {
    id: 90,
    sha: "abc",
    ref: "main",
    environment: "production",
    task: "deploy",
    production_environment: true,
    created_at: "2026-11-01T00:00:00Z",
    payload: { token: "hidden" },
  };
  for (const name of ["deployments.list", "deployments.get"]) {
    const result = await run(
      name,
      name.endsWith("get") ? { deployment_id: 90 } : { environment: "production", sha: "abc" },
      name.endsWith("get") ? deployment : [deployment],
    );
    assert.ok(!JSON.stringify(result).includes("hidden"));
  }
  const states = [
    {
      id: 92,
      state: "success",
      environment: "production",
      created_at: "2026-11-01T00:02:00Z",
      log_url: "hidden",
      environment_url: "hidden",
    },
    { id: 91, state: "in_progress", created_at: "2026-11-01T00:01:00Z", target_url: "hidden" },
  ];
  const result = await run(
    "deployments.statuses",
    { deployment_id: 90, page: 1, per_page: 10 },
    states,
    (r) => assert.match(r.path, /\/deployments\/90\/statuses\?/),
  );
  assert.deepEqual(
    (result as any).data.map((x: any) => x.state),
    ["success", "in_progress"],
  );
  assert.ok(!JSON.stringify(result).includes("hidden"));
  await run("deployments.status", { deployment_id: 90, status_id: 92 }, states[0], (r) =>
    assert.equal(r.path, "/repos/octocat/Hello-World/deployments/90/statuses/92"),
  );
});

test("GitHub environment inventory encodes names and keeps policy summaries without reviewer identities", async () => {
  const env = {
    id: 20,
    name: "Production/EU",
    created_at: "2026-11-01T00:00:00Z",
    protection_rules: [
      {
        id: 1,
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [{ reviewer: { login: "hidden" } }],
      },
    ],
    deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
    secrets: { token: "hidden" },
  };
  for (const name of ["environments.list", "environments.get"]) {
    const result = await run(
      name,
      name.endsWith("get") ? { environment_name: "Production/EU" } : {},
      name.endsWith("get") ? env : { total_count: 1, environments: [env] },
      (r) => {
        if (name.endsWith("get"))
          assert.equal(r.path, "/repos/octocat/Hello-World/environments/Production%2FEU");
      },
    );
    assert.ok(JSON.stringify(result).includes("required_reviewers"));
    assert.ok(!JSON.stringify(result).includes("hidden"));
  }
});

test("GitHub check suite and suite-run summaries preserve app and pull-request joins", async () => {
  const suite = {
    id: 30,
    head_sha: "abc",
    head_branch: null,
    status: null,
    conclusion: null,
    pull_requests: null,
    app: { id: 4, slug: "ci", name: "CI", client_secret: "hidden" },
    repository: { temp_clone_token: "hidden" },
  };
  const suiteResult = await run(
    "checks.suites",
    { ref: "feature/report", app_id: 4, check_name: "build" },
    { total_count: 1, check_suites: [suite] },
    (r) =>
      assert.match(r.path, /\/commits\/feature%2Freport\/check-suites\?app_id=4&check_name=build$/),
  );
  assert.equal((suiteResult as any).data.check_suites[0].pull_requests, null);
  assert.ok(!JSON.stringify(suiteResult).includes("hidden"));
  await run("checks.suite", { check_suite_id: 30 }, suite, (r) =>
    assert.equal(r.path, "/repos/octocat/Hello-World/check-suites/30"),
  );
  const runs = await run(
    "checks.suite-runs",
    { check_suite_id: 30, filter: "all", status: "completed" },
    {
      total_count: 1,
      check_runs: [
        {
          id: 31,
          name: "build",
          head_sha: "abc",
          status: "completed",
          conclusion: "success",
          html_url: null,
          check_suite: { id: 30 },
          output: { title: "Build", annotations_count: 5, summary: "hidden", text: "hidden" },
          details_url: "hidden",
        },
      ],
    },
  );
  assert.equal((runs as any).data.check_runs[0].output.annotations_count, 5);
  assert.ok(!JSON.stringify(runs).includes("hidden"));
});

test("GitHub status history retains repeated contexts rather than replacing the combined-status contract", async () => {
  const result = await run(
    "statuses.list",
    { ref: "main", per_page: 2 },
    [
      {
        id: 2,
        state: "success",
        context: "ci/build",
        created_at: "2026-11-01T00:02:00Z",
        target_url: "hidden",
      },
      { id: 1, state: "pending", context: "ci/build", created_at: "2026-11-01T00:01:00Z" },
    ],
    (r) => assert.match(r.path, /\/commits\/main\/statuses\?per_page=2$/),
  );
  assert.deepEqual(
    (result as any).data.map((x: any) => x.context),
    ["ci/build", "ci/build"],
  );
  assert.ok(!JSON.stringify(result).includes("hidden"));
});

test("GitHub commit lookup and comparison preserve summaries and encoded cross-fork refs with explicit paging", async () => {
  const listed = await run(
    "commits.list",
    { sha: "release/1", path: "src/app.ts", since: "2026-11-01T00:00:00Z" },
    [commit],
    (r) => {
      const u = new URL(r.path, "https://api.github.com");
      assert.equal(u.searchParams.get("sha"), "release/1");
      assert.equal(u.searchParams.get("path"), "src/app.ts");
    },
  );
  assert.ok(!JSON.stringify(listed).includes("hidden"));
  const single = await run(
    "commits.get",
    { ref: "abc", page: 2, per_page: 10 },
    { ...commit, stats: { additions: 5, deletions: 2, total: 7 }, files: [file] },
  );
  assert.equal((single as any).data.files[0].changes, 7);
  assert.ok(!JSON.stringify(single).includes("hidden"));
  const comparison = {
    status: "ahead",
    ahead_by: 300,
    behind_by: 0,
    total_commits: 300,
    base_commit: commit,
    merge_base_commit: commit,
    commits: [commit],
    files: [file],
  };
  const result = await run(
    "commits.compare",
    { base: "release/1", head: "contributor:feature/report" },
    comparison,
    (r) =>
      assert.equal(
        r.path,
        "/repos/octocat/Hello-World/compare/release%2F1...contributor%3Afeature%2Freport?page=1&per_page=100",
      ),
  );
  assert.equal((result as any).data.total_commits, 300);
  assert.equal((result as any).data.commits.length, 1);
  assert.ok(!JSON.stringify(result).includes("hidden"));
  const { files: _files, ...secondPage } = comparison;
  const page = await run(
    "commits.compare",
    { base: "main", head: "feature", page: 2 },
    secondPage,
    undefined,
    [
      [
        "Link",
        '<https://api.github.com/repos/octocat/Hello-World/compare/main...feature?page=3&per_page=100>; rel="next"',
      ],
    ],
  );
  assert.equal((page as any).data.files, undefined);
  assert.equal((page as any).pagination.nextPage, 3);
});

test("GitHub reporting ignores nonadvancing/ambiguous Link pages and retains permission and throttling semantics", async () => {
  for (const next of ["page=1", "page=2&page=3"]) {
    const result = await run(
      "actions.artifacts",
      { page: 1 },
      { total_count: 0, artifacts: [] },
      undefined,
      [
        [
          "Link",
          `<https://api.github.com/repos/octocat/Hello-World/actions/artifacts?${next}>; rel="next"`,
        ],
      ],
    );
    assert.deepEqual((result as any).pagination, {});
  }
  await assert.rejects(run("environments.list", {}, { message: "hidden" }, undefined, [], 403), {
    code: "github-forbidden",
  });
  await assert.rejects(
    run("actions.artifacts", {}, { message: "hidden" }, undefined, [["Retry-After", "12"]], 429),
    { code: "github-rate-limited", retryAfterSeconds: 12 },
  );
  await assert.rejects(
    run(
      "deployments.status",
      { deployment_id: 1, status_id: 2 },
      { message: "hidden" },
      undefined,
      [],
      404,
    ),
    { code: "github-not-found" },
  );
});
