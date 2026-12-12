import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { githubApiVersion, githubProvider } from "../src/extensions/github/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

function operation(name: string) {
  const value = githubProvider.operations.find((entry) => entry.name === `github.${name}`);
  assert.ok(value, name);
  return value;
}
const repo = { owner: "octocat", repo: "Hello-World" };
const response = (
  data: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(data)]) });

test("GitHub package installs typed documented operations without execution or credential administration", () => {
  assert.doesNotThrow(() => new Extensions({ providerPackages: [githubProvider] }));
  assert.equal(githubProvider.operations.length, 60);
  for (const method of githubProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true, method.name);
    for (const key of ["token", "headers", "host", "url", "authorization", "command"])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "caller-value" }).success,
        false,
        `${method.name}.${key}`,
      );
  }
  assert.equal(
    operation("issues.get").input.safeParse({ ...repo, issue_number: 1.5 }).success,
    false,
  );
  assert.equal(operation("issues.list").input.safeParse({ ...repo, per_page: 101 }).success, false);
  for (const name of ["..", ".", "owner/repo", "owner?token=x", "owner%2frepo"])
    assert.equal(
      operation("repositories.get").input.safeParse({ ...repo, owner: name }).success,
      false,
    );
});

test("GitHub lists encode filters and return native rows with safe next-page metadata, without replaying links", async () => {
  const method = operation("issues.list");
  let calls = 0;
  const data = [
    { number: 1, title: "Issue", labels: [{ name: "bug" }], extra_native_field: true },
    {
      number: 2,
      pull_request: { url: "https://api.github.com/repos/octocat/Hello-World/pulls/2" },
    },
  ];
  const result = await method.run({
    input: method.input.parse({
      ...repo,
      state: "all",
      labels: "bug,help wanted",
      per_page: 20,
      page: 2,
    }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.host, "https://api.github.com");
        assert.equal(request.method, "GET");
        assert.equal(
          request.path,
          "/repos/octocat/Hello-World/issues?page=2&per_page=20&state=all&labels=bug%2Chelp+wanted",
        );
        assert.equal(
          request.headers?.find(([key]) => key === "x-github-api-version")?.[1],
          githubApiVersion,
        );
        assert.equal(
          request.headers?.find(([key]) => key === "accept")?.[1],
          "application/vnd.github+json",
        );
        return response(data, 200, [
          [
            "Link",
            '<https://api.github.com/repos/octocat/Hello-World/issues?page=3&per_page=20>; rel="next", <https://api.github.com/repos/octocat/Hello-World/issues?page=7>; rel="last"',
          ],
        ]);
      },
    },
  });
  assert.deepEqual(method.output.parse(result), { data, pagination: { nextPage: 3 } });
  assert.equal(calls, 1);
});

test("GitHub pagination never exposes or follows arbitrary continuation URLs", async () => {
  const method = operation("issues.list");
  for (const link of [
    '<https://evil.example/repos/octocat/Hello-World/issues?page=2>; rel="next"',
    '<https://secret@api.github.com/repos/octocat/Hello-World/issues?page=2>; rel="next"',
    '<https://api.github.com/other?page=2>; rel="next"',
    '<https://api.github.com/repos/octocat/Hello-World/issues?page=NaN>; rel="next"',
    '<https://api.github.com/repositories/1300192/pulls?page=2>; rel="next"',
    '<https://api.github.com/repositories/not-a-number/issues?page=2>; rel="next"',
    '<https://api.github.com/repositories/1300192/issues?page=1>; rel="next"',
    '<https://evil.example/repositories/1300192/issues?page=2>; rel="next"',
    "malformed",
  ]) {
    const result = await method.run({
      input: repo,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response([], 200, [["link", link]]);
        },
      },
    });
    assert.deepEqual(result, { data: [], pagination: {} });
  }
});

test("GitHub repository metadata never returns temporary clone credentials, including nested repositories", async () => {
  const method = operation("actions.run");
  const result = await method.run({
    input: { ...repo, run_id: 1 },
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({
          id: 1,
          repository: { id: 2, temp_clone_token: "secret", extra: "kept" },
          head_repository: { temp_clone_token: null },
        });
      },
    },
  });
  assert.deepEqual(result, {
    data: { id: 1, repository: { id: 2, extra: "kept" }, head_repository: {} },
    pagination: {},
  });
});

test("GitHub narrow issue and comment writes preserve omitted fields and explicit nulls or empty arrays", async () => {
  for (const [name, input, expectedPath, expectedBody] of [
    [
      "issues.create",
      { ...repo, title: "Finding", body: "Details", labels: ["bug"] },
      "/repos/octocat/Hello-World/issues",
      { title: "Finding", body: "Details", labels: ["bug"] },
    ],
    [
      "issues.update",
      { ...repo, issue_number: 3, milestone: null, assignees: [], state: "closed" },
      "/repos/octocat/Hello-World/issues/3",
      { milestone: null, assignees: [], state: "closed" },
    ],
    [
      "comments.create",
      { ...repo, issue_number: 3, body: "Reviewed" },
      "/repos/octocat/Hello-World/issues/3/comments",
      { body: "Reviewed" },
    ],
    [
      "comments.update",
      { ...repo, comment_id: 99, body: "Corrected" },
      "/repos/octocat/Hello-World/issues/comments/99",
      { body: "Corrected" },
    ],
  ] as const) {
    const method = operation(name);
    let count = 0;
    const result = await method.run({
      input: method.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          count++;
          assert.equal(request.path, expectedPath);
          assert.equal(request.method, name.endsWith("update") ? "PATCH" : "POST");
          assert.deepEqual(JSON.parse(String(request.body)), expectedBody);
          return response(
            { id: 99, node_id: "opaque", body: "retained" },
            name.endsWith("create") ? 201 : 200,
          );
        },
      },
    });
    assert.deepEqual(method.output.parse(result), {
      data: { id: 99, node_id: "opaque", body: "retained" },
      pagination: {},
    });
    assert.equal(count, 1);
  }
});

test("GitHub CI, reviews and releases keep endpoint-specific native container shapes and encoded refs", async () => {
  for (const [name, input, data, path] of [
    [
      "actions.runs",
      repo,
      { total_count: 1, workflow_runs: [{ id: 1, conclusion: "success" }] },
      "/repos/octocat/Hello-World/actions/runs",
    ],
    [
      "actions.jobs",
      { ...repo, run_id: 1 },
      { total_count: 1, jobs: [{ steps: [{ conclusion: "failure" }] }] },
      "/repos/octocat/Hello-World/actions/runs/1/jobs",
    ],
    [
      "checks.list",
      { ...repo, ref: "feature/dashboard" },
      { total_count: 0, check_runs: [] },
      "/repos/octocat/Hello-World/commits/feature%2Fdashboard/check-runs",
    ],
    [
      "reviews.list",
      { ...repo, pull_number: 4 },
      [{ id: 1, state: "APPROVED" }],
      "/repos/octocat/Hello-World/pulls/4/reviews",
    ],
    [
      "releases.latest",
      repo,
      { tag_name: "v1", assets: [{ download_count: 4 }] },
      "/repos/octocat/Hello-World/releases/latest",
    ],
  ] as const) {
    const method = operation(name);
    const result = await method.run({
      input: method.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.path, path);
          return response(data);
        },
      },
    });
    assert.deepEqual(method.output.parse(result), { data, pagination: {} });
  }
});

test("GitHub primary and secondary limits expose safe retry hints and never replay business requests", async () => {
  for (const [status, headers, data, expected] of [
    [429, [["retry-after", "12"]], {}, 12],
    [
      403,
      [
        ["x-ratelimit-remaining", "0"],
        ["x-ratelimit-reset", "0"],
      ],
      {},
      0,
    ],
    [403, [], { message: "You have exceeded a secondary rate limit. secret-value" }, 60],
    [429, [["retry-after", "malformed-secret"]], {}, 60],
  ] as [number, [string, string][], unknown, number][]) {
    let count = 0;
    const method = operation("comments.create");
    await assert.rejects(
      method.run({
        input: { ...repo, issue_number: 1, body: "once" },
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return response(data, status, headers);
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, "github-rate-limited");
        assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, expected);
        assert.equal((error as Error).message.includes("secret"), false);
        return true;
      },
    );
    assert.equal(count, 1);
  }
});

test("GitHub distinguishes forbidden access from limits and keeps error bodies out of diagnostics", async () => {
  for (const [status, code] of [
    [401, "github-unauthorized"],
    [403, "github-forbidden"],
    [404, "github-not-found"],
    [409, "github-conflict"],
    [422, "github-validation-failed"],
    [302, "provider-http-error"],
  ] as const) {
    await assert.rejects(
      operation("issues.get").run({
        input: { ...repo, issue_number: 1 },
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response({ message: "private diagnostic", token: "secret" }, status);
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        assert.doesNotMatch((error as Error).message, /private diagnostic|secret/);
        return true;
      },
    );
  }
});

test("GitHub numeric repository next links retain page metadata and original request context", async () => {
  const method = operation("issues.list");
  const first = await method.run({
    input: method.input.parse({ owner: "octocat", repo: "Spoon-Knife", page: 3, state: "all" }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.path, "/repos/octocat/Spoon-Knife/issues?page=3&state=all");
        return response([{ number: 1 }], 200, [
          ["Link", '<https://api.github.com/repositories/1300192/issues?page=4>; rel="next"'],
        ]);
      },
    },
  });
  assert.deepEqual(method.output.parse(first), {
    data: [{ number: 1 }],
    pagination: { nextPage: 4 },
  });
  const last = await method.run({
    input: method.input.parse({ owner: "octocat", repo: "Spoon-Knife", page: 4, state: "all" }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.path, "/repos/octocat/Spoon-Knife/issues?page=4&state=all");
        return response([{ number: 2 }]);
      },
    },
  });
  assert.deepEqual(last, { data: [{ number: 2 }], pagination: {} });
});
