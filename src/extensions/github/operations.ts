import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderPackage,
  type ProviderResponse,
} from "../provider.ts";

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
      if (
        url.origin !== "https://api.github.com" ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname !== path.split("?")[0]
      )
        continue;
      const page = url.searchParams.get("page");
      if (page && /^\d+$/.test(page) && Number.isSafeInteger(Number(page)) && Number(page) > 0)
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
      const page = nextPage(response, path);
      return { data, pagination: page === undefined ? {} : { nextPage: page } };
    },
  });
}

export const githubProvider: ProviderPackage = {
  id: "github",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
