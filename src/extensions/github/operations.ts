import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderPackage,
  type ProviderResponse,
} from "../provider.ts";

import { githubGraphqlOperations } from "./graphql.ts";

export const githubApiVersion = "2026-03-10";
const segment = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_.-]+$/)
  .refine((value) => value !== "." && value !== "..");
const identifier = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ref = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.split("/").some((part) => part === "." || part === ".."));
const repository = { owner: segment, repo: segment };
const issue = { ...repository, issue_number: identifier };
const pull = { ...repository, pull_number: identifier };
const paging = {
  page: identifier.optional(),
  per_page: z.number().int().min(1).max(100).optional(),
};
const direction = z.enum(["asc", "desc"]).optional();
const since = z.iso.datetime({ offset: true }).optional();
const object = z.record(z.string(), z.json());
const array = z.array(z.json());
type Descriptor = {
  name: string;
  path: string;
  shape: Record<string, z.ZodType>;
  method?: "GET" | "POST" | "PATCH";
  body?: string[];
  output?: z.ZodType;
  description: string;
  example: Record<string, z.JSONType>;
};
const repoExample = { owner: "octocat", repo: "Hello-World" };
const issueExample = { ...repoExample, issue_number: 1 };
const pullExample = { ...repoExample, pull_number: 1 };

// Reporting projections intentionally omit payloads, log/download URLs and commit patches.
const timestamp = z.string().nullable().optional();
const nonnegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const actor = z.object({ id: identifier, login: z.string() }).nullable();
const workflow = z.object({
  id: identifier,
  name: z.string().optional(),
  path: z.string().optional(),
  state: z.string().optional(),
  created_at: timestamp,
  updated_at: timestamp,
  deleted_at: timestamp,
  html_url: z.string().optional(),
});
const runSummary = z.object({
  id: identifier,
  workflow_id: identifier.optional(),
  check_suite_id: identifier.optional(),
  name: z.string().nullable().optional(),
  display_title: z.string().optional(),
  head_branch: z.string().nullable().optional(),
  head_sha: z.string().optional(),
  run_number: nonnegative.optional(),
  run_attempt: identifier.optional(),
  event: z.string().optional(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
  run_started_at: timestamp,
  actor: actor.optional(),
  triggering_actor: actor.optional(),
  html_url: z.string().nullable().optional(),
});
const jobSummary = z.object({
  id: identifier,
  run_id: identifier,
  run_attempt: identifier.optional(),
  name: z.string().optional(),
  workflow_name: z.string().nullable().optional(),
  head_sha: z.string().optional(),
  head_branch: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  created_at: timestamp,
  started_at: timestamp,
  completed_at: timestamp,
  html_url: z.string().nullable().optional(),
  steps: z
    .array(
      z.object({
        number: nonnegative,
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable().optional(),
        started_at: timestamp,
        completed_at: timestamp,
      }),
    )
    .optional(),
  labels: z.array(z.string()).optional(),
  runner_id: z.number().int().nullable().optional(),
  runner_name: z.string().nullable().optional(),
  runner_group_id: z.number().int().nullable().optional(),
  runner_group_name: z.string().nullable().optional(),
});
const artifact = z.object({
  id: identifier,
  name: z.string(),
  size_in_bytes: nonnegative,
  expired: z.boolean(),
  created_at: timestamp,
  updated_at: timestamp,
  expires_at: timestamp,
  digest: z.string().nullable().optional(),
  workflow_run: z
    .object({
      id: identifier.optional(),
      repository_id: identifier.optional(),
      head_repository_id: identifier.optional(),
      head_branch: z.string().nullable().optional(),
      head_sha: z.string().optional(),
    })
    .nullable()
    .optional(),
});
const releaseAsset = z.object({
  id: identifier,
  name: z.string(),
  label: z.string().nullable().optional(),
  state: z.string().optional(),
  content_type: z.string().optional(),
  size: nonnegative,
  digest: z.string().nullable().optional(),
  download_count: nonnegative.optional(),
  created_at: timestamp,
  updated_at: timestamp,
  uploader: actor.optional(),
});
const deployment = z.object({
  id: identifier,
  sha: z.string(),
  ref: z.string(),
  task: z.string().optional(),
  original_environment: z.string().optional(),
  environment: z.string(),
  description: z.string().nullable().optional(),
  creator: actor.optional(),
  created_at: timestamp,
  updated_at: timestamp,
  transient_environment: z.boolean().optional(),
  production_environment: z.boolean().optional(),
});
const deploymentStatus = z.object({
  id: identifier,
  state: z.string(),
  environment: z.string().optional(),
  description: z.string().nullable().optional(),
  creator: actor.optional(),
  created_at: timestamp,
  updated_at: timestamp,
});
const environment = z.object({
  id: identifier,
  name: z.string(),
  created_at: timestamp,
  updated_at: timestamp,
  html_url: z.string().optional(),
  protection_rules: z
    .array(
      z.object({
        id: identifier.optional(),
        type: z.string(),
        wait_timer: nonnegative.optional(),
        prevent_self_review: z.boolean().optional(),
      }),
    )
    .optional(),
  deployment_branch_policy: z
    .object({ protected_branches: z.boolean(), custom_branch_policies: z.boolean() })
    .nullable()
    .optional(),
});
const checkSuite = z.object({
  id: identifier,
  head_branch: z.string().nullable().optional(),
  head_sha: z.string(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  before: z.string().nullable().optional(),
  after: z.string().nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
  latest_check_runs_count: nonnegative.optional(),
  app: z
    .object({ id: identifier, slug: z.string().optional(), name: z.string() })
    .nullable()
    .optional(),
  pull_requests: z
    .array(
      z.object({
        id: identifier,
        number: identifier,
        head: z.object({ ref: z.string(), sha: z.string() }).optional(),
        base: z.object({ ref: z.string(), sha: z.string() }).optional(),
      }),
    )
    .nullable()
    .optional(),
});
const checkRun = z.object({
  id: identifier,
  name: z.string(),
  head_sha: z.string(),
  external_id: z.string().nullable().optional(),
  status: z.string(),
  conclusion: z.string().nullable().optional(),
  started_at: timestamp,
  completed_at: timestamp,
  html_url: z.string().nullable().optional(),
  check_suite: z.object({ id: identifier }).nullable().optional(),
  output: z
    .object({ title: z.string().nullable().optional(), annotations_count: nonnegative.optional() })
    .optional(),
});
const commitStatus = z.object({
  id: identifier,
  state: z.string(),
  context: z.string(),
  description: z.string().nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
  creator: actor.optional(),
});
const commit = z.object({
  sha: z.string(),
  html_url: z.string().optional(),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().optional(), date: timestamp }).nullable().optional(),
    committer: z.object({ name: z.string().optional(), date: timestamp }).nullable().optional(),
    comment_count: nonnegative.optional(),
  }),
  author: actor.optional(),
  committer: actor.optional(),
  parents: z.array(z.object({ sha: z.string() })).optional(),
});
const changedFile = z.object({
  sha: z.string().optional(),
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.string(),
  additions: nonnegative,
  deletions: nonnegative,
  changes: nonnegative,
});
const comparison = z.object({
  status: z.string(),
  ahead_by: nonnegative,
  behind_by: nonnegative,
  total_commits: nonnegative,
  base_commit: commit,
  merge_base_commit: commit,
  commits: z.array(commit),
  files: z.array(changedFile).optional(),
});
const workflowId = z.union([
  identifier,
  z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\?#\x00-\x1f]+$/)
    .refine((v) => v !== "." && v !== ".."),
]);
const runFilters = {
  actor: segment.optional(),
  branch: z.string().max(1024).optional(),
  event: z.string().max(255).optional(),
  status: z
    .enum([
      "completed",
      "action_required",
      "cancelled",
      "failure",
      "neutral",
      "skipped",
      "stale",
      "success",
      "timed_out",
      "in_progress",
      "queued",
      "requested",
      "waiting",
      "pending",
    ])
    .optional(),
  created: z.string().max(255).optional(),
  exclude_pull_requests: z.boolean().optional(),
  check_suite_id: identifier.optional(),
  head_sha: z.string().max(255).optional(),
};
const reportingDescriptors: Descriptor[] = [
  {
    name: "actions.workflow",
    path: "/repos/{owner}/{repo}/actions/workflows/{workflow_id}",
    shape: { ...repository, workflow_id: workflowId },
    output: workflow,
    description: "Get workflow identity, file path and enabled/deleted state without execution",
    example: { ...repoExample, workflow_id: "ci.yml" },
  },
  {
    name: "actions.workflow-runs",
    path: "/repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs",
    shape: { ...repository, workflow_id: workflowId, ...paging, ...runFilters },
    output: z.object({ total_count: nonnegative, workflow_runs: z.array(runSummary) }),
    description: "List one workflow's run summaries; filtered searches cap at 1000 results",
    example: { ...repoExample, workflow_id: "ci.yml" },
  },
  {
    name: "actions.run-attempt",
    path: "/repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}",
    shape: {
      ...repository,
      run_id: identifier,
      attempt_number: identifier,
      exclude_pull_requests: z.boolean().optional(),
    },
    output: runSummary,
    description: "Get a specific workflow run attempt without logs, rerun or dispatch",
    example: { ...repoExample, run_id: 1, attempt_number: 2 },
  },
  {
    name: "actions.attempt-jobs",
    path: "/repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
    shape: { ...repository, run_id: identifier, attempt_number: identifier, ...paging },
    output: z.object({ total_count: nonnegative, jobs: z.array(jobSummary) }),
    description: "List jobs, runner allocation and ordered step conclusions for one attempt",
    example: { ...repoExample, run_id: 1, attempt_number: 2 },
  },
  {
    name: "actions.artifacts",
    path: "/repos/{owner}/{repo}/actions/artifacts",
    shape: { ...repository, ...paging, name: z.string().max(255).optional() },
    output: z.object({ total_count: nonnegative, artifacts: z.array(artifact) }),
    description: "List repository artifact size, expiry, digest and run joins; no download links",
    example: repoExample,
  },
  {
    name: "actions.run-artifacts",
    path: "/repos/{owner}/{repo}/actions/runs/{run_id}/artifacts",
    shape: {
      ...repository,
      run_id: identifier,
      ...paging,
      name: z.string().max(255).optional(),
      direction,
    },
    output: z.object({ total_count: nonnegative, artifacts: z.array(artifact) }),
    description: "List a run's artifact metadata without downloading archives",
    example: { ...repoExample, run_id: 1 },
  },
  {
    name: "actions.artifact",
    path: "/repos/{owner}/{repo}/actions/artifacts/{artifact_id}",
    shape: { ...repository, artifact_id: identifier },
    output: artifact,
    description: "Get one artifact's identity, byte size, expiry and digest without content",
    example: { ...repoExample, artifact_id: 1 },
  },
  {
    name: "releases.assets",
    path: "/repos/{owner}/{repo}/releases/{release_id}/assets",
    shape: { ...repository, release_id: identifier, ...paging },
    output: z.array(releaseAsset),
    description:
      "Page release asset identities, byte sizes, digests and download counts without binary links",
    example: { ...repoExample, release_id: 1 },
  },
  {
    name: "deployments.list",
    path: "/repos/{owner}/{repo}/deployments",
    shape: {
      ...repository,
      ...paging,
      sha: z.string().max(255).optional(),
      ref: ref.optional(),
      task: z.string().max(255).optional(),
      environment: z.string().max(255).optional(),
    },
    output: z.array(deployment),
    description:
      "List deployment identities, refs and environment metadata with arbitrary payloads omitted",
    example: repoExample,
  },
  {
    name: "deployments.get",
    path: "/repos/{owner}/{repo}/deployments/{deployment_id}",
    shape: { ...repository, deployment_id: identifier },
    output: deployment,
    description:
      "Get deployment identity and environment observations without triggering a deployment",
    example: { ...repoExample, deployment_id: 1 },
  },
  {
    name: "deployments.statuses",
    path: "/repos/{owner}/{repo}/deployments/{deployment_id}/statuses",
    shape: { ...repository, deployment_id: identifier, ...paging },
    output: z.array(deploymentStatus),
    description: "List deployment status history; GitHub retains previous statuses for 90 days",
    example: { ...repoExample, deployment_id: 1 },
  },
  {
    name: "deployments.status",
    path: "/repos/{owner}/{repo}/deployments/{deployment_id}/statuses/{status_id}",
    shape: { ...repository, deployment_id: identifier, status_id: identifier },
    output: deploymentStatus,
    description: "Get one deployment status without external log or environment URLs",
    example: { ...repoExample, deployment_id: 1, status_id: 2 },
  },
  {
    name: "environments.list",
    path: "/repos/{owner}/{repo}/environments",
    shape: { ...repository, ...paging },
    output: z.object({ total_count: nonnegative, environments: z.array(environment) }),
    description:
      "List deployment environment identities and projected protection-policy metadata; no secrets",
    example: repoExample,
  },
  {
    name: "environments.get",
    path: "/repos/{owner}/{repo}/environments/{environment_name}",
    shape: {
      ...repository,
      environment_name: z
        .string()
        .min(1)
        .max(255)
        .refine((v) => v !== "." && v !== ".." && !/[\x00-\x1f]/.test(v)),
    },
    output: environment,
    description:
      "Get one named deployment environment without modifying protection or reading secrets",
    example: { ...repoExample, environment_name: "production" },
  },
  {
    name: "checks.suites",
    path: "/repos/{owner}/{repo}/commits/{ref}/check-suites",
    shape: {
      ...repository,
      ref,
      ...paging,
      app_id: identifier.optional(),
      check_name: z.string().max(255).optional(),
    },
    output: z.object({ total_count: nonnegative, check_suites: z.array(checkSuite) }),
    description:
      "List check suites for a ref with app identity, status, conclusion and pull-request joins",
    example: { ...repoExample, ref: "main" },
  },
  {
    name: "checks.suite",
    path: "/repos/{owner}/{repo}/check-suites/{check_suite_id}",
    shape: { ...repository, check_suite_id: identifier },
    output: checkSuite,
    description: "Get one check suite without creating or rerequesting checks",
    example: { ...repoExample, check_suite_id: 1 },
  },
  {
    name: "checks.suite-runs",
    path: "/repos/{owner}/{repo}/check-suites/{check_suite_id}/check-runs",
    shape: {
      ...repository,
      check_suite_id: identifier,
      ...paging,
      check_name: z.string().max(255).optional(),
      status: z.enum(["queued", "in_progress", "completed"]).optional(),
      filter: z.enum(["latest", "all"]).optional(),
    },
    output: z.object({ total_count: nonnegative, check_runs: z.array(checkRun) }),
    description: "List a suite's check run summaries without annotations, log bodies or execution",
    example: { ...repoExample, check_suite_id: 1 },
  },
  {
    name: "statuses.list",
    path: "/repos/{owner}/{repo}/commits/{ref}/statuses",
    shape: { ...repository, ref, ...paging },
    output: z.array(commitStatus),
    description: "List commit-status history by context, distinct from the latest combined status",
    example: { ...repoExample, ref: "main" },
  },
  {
    name: "commits.list",
    path: "/repos/{owner}/{repo}/commits",
    shape: {
      ...repository,
      ...paging,
      sha: ref.optional(),
      path: z.string().max(4096).optional(),
      author: z.string().max(255).optional(),
      committer: z.string().max(255).optional(),
      since,
      until: z.iso.datetime({ offset: true }).optional(),
    },
    output: z.array(commit),
    description:
      "List commit identities, messages and parent joins with optional branch/path/author/time filters",
    example: repoExample,
  },
  {
    name: "commits.get",
    path: "/repos/{owner}/{repo}/commits/{ref}",
    shape: { ...repository, ref, ...paging },
    output: commit.extend({
      stats: z
        .object({
          total: nonnegative.optional(),
          additions: nonnegative.optional(),
          deletions: nonnegative.optional(),
        })
        .optional(),
      files: z.array(changedFile).optional(),
    }),
    description:
      "Get commit metadata and paged changed-file summaries; no patches, signatures or file content; 3000-file cap",
    example: { ...repoExample, ref: "main" },
  },
  {
    name: "commits.compare",
    path: "/repos/{owner}/{repo}/compare/{base}...{head}",
    shape: {
      ...repository,
      base: ref.refine((v) => !v.includes("...")),
      head: ref.refine((v) => !v.includes("...")),
      page: identifier.default(1),
      per_page: z.number().int().min(1).max(100).default(100),
    },
    output: comparison,
    description:
      "Compare explicit base/head refs with paged chronological commits; files appear only on page one and cap at 300",
    example: { ...repoExample, base: "main", head: "feature" },
  },
];

/** Explicit endpoint inventory. Every path, verb and input is deployment-owned. */
const descriptors: Descriptor[] = [
  {
    name: "repositories.get",
    path: "/repos/{owner}/{repo}",
    shape: repository,
    description: "Get repository metadata",
    example: repoExample,
  },
  {
    name: "repositories.list-mine",
    path: "/user/repos",
    shape: {
      ...paging,
      visibility: z.enum(["all", "public", "private"]).optional(),
      affiliation: z.string().optional(),
      type: z.enum(["all", "owner", "public", "private", "member"]).optional(),
      sort: z.enum(["created", "updated", "pushed", "full_name"]).optional(),
      direction,
      since,
      before: z.iso.datetime({ offset: true }).optional(),
    },
    output: array,
    description: "List the authenticated user's repositories",
    example: {},
  },
  {
    name: "repositories.list-organization",
    path: "/orgs/{org}/repos",
    shape: {
      org: segment,
      ...paging,
      type: z.enum(["all", "public", "private", "forks", "sources", "member"]).optional(),
      sort: z.enum(["created", "updated", "pushed", "full_name"]).optional(),
      direction,
    },
    output: array,
    description: "List organization repositories",
    example: { org: "github" },
  },
  {
    name: "repositories.list-user",
    path: "/users/{username}/repos",
    shape: {
      username: segment,
      ...paging,
      type: z.enum(["all", "owner", "member"]).optional(),
      sort: z.enum(["created", "updated", "pushed", "full_name"]).optional(),
      direction,
    },
    output: array,
    description: "List a user's public repositories",
    example: { username: "octocat" },
  },
  {
    name: "issues.list",
    path: "/repos/{owner}/{repo}/issues",
    shape: {
      ...repository,
      ...paging,
      state: z.enum(["open", "closed", "all"]).optional(),
      milestone: z.string().optional(),
      assignee: z.string().optional(),
      creator: segment.optional(),
      mentioned: segment.optional(),
      labels: z.string().optional(),
      sort: z.enum(["created", "updated", "comments"]).optional(),
      direction,
      since,
    },
    output: array,
    description: "List repository issues, including pull requests identified by pull_request",
    example: repoExample,
  },
  {
    name: "issues.get",
    path: "/repos/{owner}/{repo}/issues/{issue_number}",
    shape: issue,
    description: "Get an issue or pull request's issue metadata",
    example: issueExample,
  },
  {
    name: "issues.create",
    method: "POST",
    path: "/repos/{owner}/{repo}/issues",
    shape: {
      ...repository,
      title: z.string().min(1),
      body: z.string().optional(),
      assignees: z.array(segment).optional(),
      milestone: identifier.optional(),
      labels: z.array(z.string()).optional(),
    },
    body: ["title", "body", "assignees", "milestone", "labels"],
    description: "Create one issue without replay",
    example: { ...repoExample, title: "Investigate dashboard finding" },
  },
  {
    name: "issues.update",
    method: "PATCH",
    path: "/repos/{owner}/{repo}/issues/{issue_number}",
    shape: {
      ...issue,
      title: z.string().min(1).optional(),
      body: z.string().nullable().optional(),
      state: z.enum(["open", "closed"]).optional(),
      state_reason: z.enum(["completed", "not_planned", "reopened"]).nullable().optional(),
      assignees: z.array(segment).optional(),
      milestone: identifier.nullable().optional(),
      labels: z.array(z.string()).optional(),
    },
    body: ["title", "body", "state", "state_reason", "assignees", "milestone", "labels"],
    description:
      "Update explicitly supplied issue fields; empty arrays clear assignments or labels",
    example: { ...issueExample, state: "closed", state_reason: "completed" },
  },
  {
    name: "comments.list",
    path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
    shape: { ...issue, ...paging, since },
    output: array,
    description: "List issue or pull request discussion comments",
    example: issueExample,
  },
  {
    name: "comments.get",
    path: "/repos/{owner}/{repo}/issues/comments/{comment_id}",
    shape: { ...repository, comment_id: identifier },
    description: "Get one issue discussion comment",
    example: { ...repoExample, comment_id: 1 },
  },
  {
    name: "comments.create",
    method: "POST",
    path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
    shape: { ...issue, body: z.string().min(1) },
    body: ["body"],
    description: "Create an issue or pull request discussion comment without replay",
    example: { ...issueExample, body: "Dashboard finding reviewed." },
  },
  {
    name: "comments.update",
    method: "PATCH",
    path: "/repos/{owner}/{repo}/issues/comments/{comment_id}",
    shape: { ...repository, comment_id: identifier, body: z.string().min(1) },
    body: ["body"],
    description: "Update one discussion comment without replay",
    example: { ...repoExample, comment_id: 1, body: "Updated dashboard finding." },
  },
  {
    name: "pulls.list",
    path: "/repos/{owner}/{repo}/pulls",
    shape: {
      ...repository,
      ...paging,
      state: z.enum(["open", "closed", "all"]).optional(),
      head: z.string().optional(),
      base: z.string().optional(),
      sort: z.enum(["created", "updated", "popularity", "long-running"]).optional(),
      direction,
    },
    output: array,
    description: "List pull requests",
    example: repoExample,
  },
  {
    name: "pulls.get",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}",
    shape: pull,
    description: "Get pull request metadata and mergeability observations",
    example: pullExample,
  },
  {
    name: "pulls.files",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}/files",
    shape: { ...pull, ...paging },
    output: array,
    description: "List changed files; GitHub limits this endpoint to 3000 files",
    example: pullExample,
  },
  {
    name: "pulls.commits",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}/commits",
    shape: { ...pull, ...paging },
    output: array,
    description: "List pull request commits; GitHub limits this endpoint to 250 commits",
    example: pullExample,
  },
  {
    name: "reviews.list",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}/reviews",
    shape: { ...pull, ...paging },
    output: array,
    description: "List pull request reviews chronologically",
    example: pullExample,
  },
  {
    name: "reviews.get",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}",
    shape: { ...pull, review_id: identifier },
    description: "Get one pull request review",
    example: { ...pullExample, review_id: 1 },
  },
  {
    name: "reviews.requested",
    path: "/repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
    shape: pull,
    description: "List users and teams requested to review",
    example: pullExample,
  },
  {
    name: "actions.runs",
    path: "/repos/{owner}/{repo}/actions/runs",
    shape: {
      ...repository,
      ...paging,
      actor: segment.optional(),
      branch: z.string().optional(),
      event: z.string().optional(),
      status: z
        .enum([
          "completed",
          "action_required",
          "cancelled",
          "failure",
          "neutral",
          "skipped",
          "stale",
          "success",
          "timed_out",
          "in_progress",
          "queued",
          "requested",
          "waiting",
          "pending",
        ])
        .optional(),
      created: z.string().optional(),
      exclude_pull_requests: z.boolean().optional(),
      check_suite_id: identifier.optional(),
      head_sha: z.string().optional(),
    },
    description:
      "List workflow runs with total_count and workflow_runs; filtered searches cap at 1000 runs",
    example: repoExample,
  },
  {
    name: "actions.run",
    path: "/repos/{owner}/{repo}/actions/runs/{run_id}",
    shape: { ...repository, run_id: identifier, exclude_pull_requests: z.boolean().optional() },
    description: "Get workflow run metadata without logs or execution",
    example: { ...repoExample, run_id: 1 },
  },
  {
    name: "actions.jobs",
    path: "/repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
    shape: {
      ...repository,
      run_id: identifier,
      ...paging,
      filter: z.enum(["latest", "all"]).optional(),
    },
    description: "List jobs and step conclusions for a workflow run",
    example: { ...repoExample, run_id: 1 },
  },
  {
    name: "actions.job",
    path: "/repos/{owner}/{repo}/actions/jobs/{job_id}",
    shape: { ...repository, job_id: identifier },
    description: "Get a workflow job and step conclusions",
    example: { ...repoExample, job_id: 1 },
  },
  {
    name: "actions.workflows",
    path: "/repos/{owner}/{repo}/actions/workflows",
    shape: { ...repository, ...paging },
    description: "List workflow metadata without executing workflows",
    example: repoExample,
  },
  {
    name: "checks.list",
    path: "/repos/{owner}/{repo}/commits/{ref}/check-runs",
    shape: {
      ...repository,
      ref,
      ...paging,
      check_name: z.string().optional(),
      status: z.enum(["queued", "in_progress", "completed"]).optional(),
      filter: z.enum(["latest", "all"]).optional(),
      app_id: identifier.optional(),
    },
    description: "List check run observations for a commit or branch",
    example: { ...repoExample, ref: "main" },
  },
  {
    name: "statuses.combined",
    path: "/repos/{owner}/{repo}/commits/{ref}/status",
    shape: { ...repository, ref, ...paging },
    description: "Get combined commit status and individual status contexts",
    example: { ...repoExample, ref: "main" },
  },
  {
    name: "releases.list",
    path: "/repos/{owner}/{repo}/releases",
    shape: { ...repository, ...paging },
    output: array,
    description: "List release metadata, including draft releases when authorized",
    example: repoExample,
  },
  {
    name: "releases.get",
    path: "/repos/{owner}/{repo}/releases/{release_id}",
    shape: { ...repository, release_id: identifier },
    description: "Get release metadata without downloading assets",
    example: { ...repoExample, release_id: 1 },
  },
  {
    name: "releases.latest",
    path: "/repos/{owner}/{repo}/releases/latest",
    shape: repository,
    description: "Get latest published full release",
    example: repoExample,
  },
  {
    name: "releases.by-tag",
    path: "/repos/{owner}/{repo}/releases/tags/{tag}",
    shape: { ...repository, tag: ref },
    description: "Get release metadata by tag",
    example: { ...repoExample, tag: "v1.0.0" },
  },
  {
    name: "labels.list",
    path: "/repos/{owner}/{repo}/labels",
    shape: { ...repository, ...paging },
    output: array,
    description: "List repository labels",
    example: repoExample,
  },
  {
    name: "milestones.list",
    path: "/repos/{owner}/{repo}/milestones",
    shape: {
      ...repository,
      ...paging,
      state: z.enum(["open", "closed", "all"]).optional(),
      sort: z.enum(["due_on", "completeness"]).optional(),
      direction,
    },
    output: array,
    description: "List repository milestones",
    example: repoExample,
  },
  {
    name: "assignees.list",
    path: "/repos/{owner}/{repo}/assignees",
    shape: { ...repository, ...paging },
    output: array,
    description: "List available issue assignees",
    example: repoExample,
  },
  ...reportingDescriptors,
];

function header(response: ProviderResponse, name: string): string | undefined {
  return response.headers.find(([key]) => key.toLowerCase() === name)?.[1];
}
function retryAfter(response: ProviderResponse): number | undefined {
  const value = header(response, "retry-after");
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  if (header(response, "x-ratelimit-remaining") === "0") {
    const reset = header(response, "x-ratelimit-reset");
    if (reset && /^\d+$/.test(reset) && Number.isSafeInteger(Number(reset)))
      return Math.max(0, Number(reset) - Math.floor(Date.now() / 1000));
  }
  return undefined;
}
function rateLimited(response: ProviderResponse): never {
  response.body.destroy();
  const retryAfterSeconds = retryAfter(response) ?? 60;
  throw new ServiceError(
    429,
    "github-rate-limited",
    "GitHub rate limit reached; the operation was not retried",
    { upstream: "may-have-been-sent", retryAfterSeconds },
  );
}
function nextPage(response: ProviderResponse, path: string): number | undefined {
  const link = header(response, "link");
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (!match?.[1]) continue;
    try {
      const url = new URL(match[1]);
      const currentUrl = new URL(path, "https://api.github.com");
      const repositoryRoute = /^\/repos\/[^/]+\/[^/]+(\/.*)$/.exec(currentUrl.pathname);
      const numericRoute = /^\/repositories\/[1-9]\d*(\/.*)$/.exec(url.pathname);
      if (
        url.origin !== "https://api.github.com" ||
        url.username ||
        url.password ||
        url.hash ||
        (url.pathname !== currentUrl.pathname &&
          !(repositoryRoute && numericRoute && repositoryRoute[1] === numericRoute[1]))
      )
        continue;
      const pages = url.searchParams.getAll("page");
      const page = pages.length === 1 ? pages[0] : undefined;
      const current = currentUrl.searchParams.get("page") ?? "1";
      if (
        page &&
        /^\d+$/.test(page) &&
        Number.isSafeInteger(Number(page)) &&
        Number(page) > Number(current)
      )
        return Number(page);
    } catch {
      /* A malformed provider Link is not a caller-supplied continuation. */
    }
  }
  return undefined;
}

function operation(descriptor: Descriptor) {
  const pathFields = [...descriptor.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  const bodyFields = descriptor.body ?? [];
  return defineOperation({
    name: `github.${descriptor.name}`,
    contractMajor: 1,
    description: `${descriptor.description}. One JSON response page up to 8 MiB. No automatic retries.`,
    requirements: { apiHosts: ["https://api.github.com"], connection: true },
    options: z.strictObject({}),
    input: z.strictObject(descriptor.shape),
    output: z.strictObject({
      data: descriptor.output ?? object,
      pagination: z.strictObject({ nextPage: identifier.optional() }),
    }),
    example: descriptor.example,
    errors: [
      "github-rate-limited",
      "github-unauthorized",
      "github-forbidden",
      "github-not-found",
      "github-conflict",
      "github-validation-failed",
      "provider-http-error",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run({ upstream, input }) {
      const route = descriptor.path.replace(/\{([^}]+)\}/g, (_, name: string) =>
        encodeURIComponent(String(input[name])),
      );
      const query = new URLSearchParams();
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined || pathFields.includes(key)) continue;
        if (bodyFields.includes(key)) body[key] = value;
        else query.set(key, String(value));
      }
      const path = `${route}${query.size ? `?${query}` : ""}`;
      const response = await upstream.request({
        host: "https://api.github.com",
        path,
        method: descriptor.method ?? "GET",
        headers: [
          ["accept", "application/vnd.github+json"],
          ["x-github-api-version", githubApiVersion],
          ["user-agent", "TDAS-GitHub/1.0"],
          ...(descriptor.method ? [["content-type", "application/json"] as [string, string]] : []),
        ],
        ...(descriptor.method ? { body: JSON.stringify(body) } : {}),
      });
      if (
        response.status === 429 ||
        (response.status === 403 &&
          (header(response, "retry-after") !== undefined ||
            header(response, "x-ratelimit-remaining") === "0"))
      )
        rateLimited(response);
      if (response.status === 403) {
        const error = await readProviderJsonBody(response);
        if (
          error &&
          typeof error === "object" &&
          "message" in error &&
          typeof error.message === "string" &&
          /secondary rate limit|abuse detection/i.test(error.message)
        )
          rateLimited(response);
        throw new ServiceError(403, "github-forbidden", "GitHub denied this operation", {
          upstream: "may-have-been-sent",
        });
      }
      const known = {
        401: "github-unauthorized",
        404: "github-not-found",
        409: "github-conflict",
        422: "github-validation-failed",
      }[response.status];
      if (known) {
        response.body.destroy();
        throw new ServiceError(response.status, known, "GitHub rejected this operation", {
          upstream: "may-have-been-sent",
        });
      }
      // Repository objects can carry a temporary clone credential, including inside run payloads.
      const native = await readProviderJson(response);
      const data: unknown = JSON.parse(
        JSON.stringify(native, (key, value: unknown) =>
          key === "temp_clone_token" ? undefined : value,
        ),
      );
      const parsed = (descriptor.output ?? object).safeParse(data);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "GitHub returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      const page = nextPage(response, path);
      return { data: parsed.data, pagination: page === undefined ? {} : { nextPage: page } };
    },
  });
}

export const githubProvider: ProviderPackage = {
  id: "github",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [...descriptors.map(operation), ...githubGraphqlOperations],
};
