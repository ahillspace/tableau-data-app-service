import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/gitlab.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { gitlabProvider } from "../src/extensions/gitlab/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

function operation(name: string) {
  const value = gitlabProvider.operations.find((entry) => entry.name === `gitlab.${name}`);
  assert.ok(value, name);
  return value;
}
const response = (
  value: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(value)]) });
const issue = {
  id: 99,
  iid: 7,
  project_id: 123,
  title: "Finding",
  state: "opened",
  labels: ["bug"],
  description: "Details",
};
const project = { id: 123, name: "Project", path: "project", path_with_namespace: "group/project" };

test("GitLab.com scoped template and explicit stable v4 descriptors install without execution endpoints", () => {
  assert.doesNotThrow(() => loadCatalog([template]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [gitlabProvider] }));
  assert.equal(gitlabProvider.operations.length, 22);
  assert.deepEqual(template.definition.apiHosts, ["https://gitlab.com/api/v4"]);
  assert.deepEqual(template.definition.scopes, []);
  for (const method of gitlabProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of [
      "token",
      "job_token",
      "private_token",
      "sudo",
      "url",
      "host",
      "headers",
      "runner_token",
    ])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
      );
  }
  for (const value of ["group/project", "123/../4", "https://gitlab.com/123"])
    assert.equal(operation("projects.get").input.safeParse({ project_id: value }).success, false);
  assert.equal(
    operation("issues.get").input.safeParse({ project_id: "123", issue_iid: 7.5 }).success,
    false,
  );
  assert.equal(operation("projects.list").input.safeParse({ per_page: 101 }).success, false);
  assert.equal(
    operation("notes.create").input.safeParse({ project_id: "123", issue_iid: 7, body: "/retry" })
      .success,
    false,
  );
  assert.equal(
    gitlabProvider.operations.some((entry) =>
      /epic|dispatch|retry|cancel|trigger/.test(entry.name),
    ),
    false,
  );
});

test("GitLab projected project and job results never expose remote URLs, tokens or nested runner credentials", async () => {
  for (const [name, input, path, data, expected] of [
    [
      "projects.get",
      { project_id: "123" },
      "/projects/123",
      {
        ...project,
        http_url_to_repo: "https://secret@gitlab.com/group/project.git",
        import_url: "https://secret@remote.invalid/repo",
        runners_token: "secret",
        web_url: "https://gitlab.com/group/project?private_token=secret",
      },
      project,
    ],
    [
      "jobs.get",
      { project_id: "123", job_id: 5 },
      "/projects/123/jobs/5",
      {
        id: 5,
        name: "test",
        status: "success",
        token: "secret",
        runner: { id: 3, description: "shared", token: "secret", authentication_token: "secret" },
        pipeline: {
          id: 10,
          sha: "abc1234",
          status: "success",
          web_url: "https://secret@remote.invalid/",
        },
        artifacts: [{ filename: "secret" }],
      },
      {
        id: 5,
        name: "test",
        status: "success",
        runner: { id: 3, description: "shared" },
        pipeline: { id: 10, sha: "abc1234", status: "success" },
      },
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.host, "https://gitlab.com/api/v4");
            assert.equal(request.path, path);
            assert.equal(request.method, "GET");
            return response(data);
          },
        },
      }),
      { data: expected, pagination: {} },
    );
  }
});

test("GitLab offset pagination trusts only safe next-page metadata without replaying provider links", async () => {
  const method = operation("issues.list");
  for (const [headers, expected] of [
    [[["X-Next-Page", "3"]], { nextPage: 3 }],
    [[["X-Next-Page", ""]], {}],
    [[["X-Next-Page", "2"]], {}],
    [
      [["Link", '<https://gitlab.com/api/v4/projects/123/issues?page=3&per_page=25>; rel="next"']],
      { nextPage: 3 },
    ],
    [[["Link", '<https://secret@gitlab.com/api/v4/projects/123/issues?page=3>; rel="next"']], {}],
    [[["Link", '<https://evil.invalid/api/v4/projects/123/issues?page=3>; rel="next"']], {}],
    [[["Link", '<https://gitlab.com/api/v4/projects/456/issues?page=3>; rel="next"']], {}],
  ] as [Array<[string, string]>, { nextPage?: number }][]) {
    let count = 0;
    const result = await method.run({
      input: method.input.parse({
        project_id: "123",
        page: 2,
        per_page: 25,
        labels: "bug,help wanted",
        state: "opened",
      }),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          count++;
          const query = new URL(request.path, "https://gitlab.com").searchParams;
          assert.equal(query.get("labels"), "bug,help wanted");
          assert.equal(query.get("page"), "2");
          return response([issue], 200, headers);
        },
      },
    });
    assert.deepEqual(result, { data: [issue], pagination: expected });
    assert.equal(count, 1);
  }
});

test("GitLab issue and note mutations use project IIDs, exact verbs and explicit bodies without business replay", async () => {
  for (const [name, input, method, path, body, data] of [
    [
      "issues.create",
      { project_id: "123", title: "Finding", labels: "bug", assignee_ids: [4] },
      "POST",
      "/projects/123/issues",
      { title: "Finding", labels: "bug", assignee_ids: [4] },
      issue,
    ],
    [
      "issues.update",
      { project_id: "123", issue_iid: 7, labels: "", assignee_ids: [], state_event: "close" },
      "PUT",
      "/projects/123/issues/7",
      { labels: "", assignee_ids: [], state_event: "close" },
      issue,
    ],
    [
      "notes.create",
      { project_id: "123", issue_iid: 7, body: "Reviewed finding" },
      "POST",
      "/projects/123/issues/7/notes",
      { body: "Reviewed finding" },
      { id: 12, body: "Reviewed finding" },
    ],
    [
      "notes.update",
      { project_id: "123", issue_iid: 7, note_id: 12, body: "Corrected finding" },
      "PUT",
      "/projects/123/issues/7/notes/12",
      { body: "Corrected finding" },
      { id: 12, body: "Corrected finding" },
    ],
  ] as const) {
    const operationValue = operation(name);
    let count = 0;
    assert.deepEqual(
      await operationValue.run({
        input: operationValue.input.parse(input),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            count++;
            assert.equal(request.method, method);
            assert.equal(request.path, path);
            assert.deepEqual(JSON.parse(String(request.body)), body);
            return response(data, method === "POST" ? 201 : 200);
          },
        },
      }),
      { data, pagination: {} },
    );
    assert.equal(count, 1);
  }
});

test("GitLab engineering reads retain current merge fields, commit identity, pipeline metadata and safe encoded release tags", async () => {
  for (const [name, input, path, data, expected] of [
    [
      "merge-requests.get",
      { project_id: "123", merge_request_iid: 7 },
      "/projects/123/merge_requests/7",
      {
        id: 80,
        iid: 7,
        project_id: 123,
        title: "Fix",
        state: "merged",
        detailed_merge_status: "not_open",
        merge_user: { id: 1, username: "reviewer" },
        merged_by: { id: 1, username: "deprecated" },
        merge_status: "deprecated",
      },
      {
        id: 80,
        iid: 7,
        project_id: 123,
        title: "Fix",
        state: "merged",
        detailed_merge_status: "not_open",
        merge_user: { id: 1, username: "reviewer" },
      },
    ],
    [
      "pipelines.get",
      { project_id: "123", pipeline_id: 8 },
      "/projects/123/pipelines/8",
      { id: 8, sha: "abc1234", status: "failed", ref: "main" },
      { id: 8, sha: "abc1234", status: "failed", ref: "main" },
    ],
    [
      "commits.get",
      { project_id: "123", sha: "abcdef012345" },
      "/projects/123/repository/commits/abcdef012345",
      { id: "abcdef012345", title: "Fix", web_url: "https://secret@remote.invalid" },
      { id: "abcdef012345", title: "Fix" },
    ],
    [
      "releases.get",
      { project_id: "123", tag_name: "release/one" },
      "/projects/123/releases/release%2Fone",
      {
        tag_name: "release/one",
        name: "One",
        assets: { links: [{ url: "https://secret@remote.invalid" }] },
      },
      { tag_name: "release/one", name: "One" },
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input: method.input.parse(input),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.path, path);
            return response(data);
          },
        },
      }),
      { data: expected, pagination: {} },
    );
  }
});

test("GitLab errors preserve safe rate hints without disclosing diagnostic data or resending writes", async () => {
  const method = operation("issues.create");
  for (const status of [400, 401, 403, 404, 409, 429, 500]) {
    let count = 0;
    await assert.rejects(
      method.run({
        input: method.example,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return response({ message: "secret token and private URL" }, status, [
              ["Retry-After", "15"],
            ]);
          },
        },
      }),
      (error: unknown) => {
        assert.equal(
          (error as { code: string }).code,
          status === 429 ? "gitlab-rate-limited" : "gitlab-http-error",
        );
        assert.doesNotMatch((error as Error).message, /secret|private/);
        if (status === 429)
          assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 15);
        return true;
      },
    );
    assert.equal(count, 1);
  }
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ wrong: true });
        },
      },
    }),
    { code: "gitlab-invalid-response" },
  );
});
