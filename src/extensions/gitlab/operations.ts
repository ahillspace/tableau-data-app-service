import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderPackage,
  type ProviderResponse,
} from "../provider.ts";

const host = "https://gitlab.com/api/v4";
const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const projectId = z.string().regex(/^[1-9]\d*$/);
const sha = z.string().regex(/^[0-9a-fA-F]{7,64}$/);
const tag = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/[\u0000-\u001f\u007f]/.test(value) &&
      !value.split(/[\\/]/).some((part) => part === "." || part === ".."),
  );
const text = z
  .string()
  .refine(
    (value) => !/^\s*\/[a-z_]+(?:\s|$)/m.test(value),
    "GitLab quick-action command lines are not supported",
  );
const paging = {
  page: numericId.optional(),
  per_page: z.number().int().min(1).max(100).optional(),
};
const project = { project_id: projectId };
const issue = { ...project, issue_iid: numericId };
const mergeRequest = { ...project, merge_request_iid: numericId };
const user = z.object({
  id: numericId,
  username: z.string(),
  name: z.string().optional(),
  state: z.string().optional(),
});
const projectOutput = z.object({
  id: numericId,
  name: z.string(),
  path: z.string(),
  path_with_namespace: z.string(),
  description: z.string().nullable().optional(),
  default_branch: z.string().nullable().optional(),
  visibility: z.string().optional(),
  archived: z.boolean().optional(),
  created_at: z.string().optional(),
  last_activity_at: z.string().optional(),
});
const issueOutput = z.object({
  id: numericId,
  iid: numericId,
  project_id: numericId,
  title: z.string(),
  description: z.string().nullable().optional(),
  state: z.string(),
  issue_type: z.string().optional(),
  confidential: z.boolean().optional(),
  labels: z.array(z.string()).optional(),
  assignees: z.array(user).optional(),
  author: user.optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  closed_at: z.string().nullable().optional(),
  due_date: z.string().nullable().optional(),
  milestone: z
    .object({
      id: numericId,
      iid: numericId.optional(),
      title: z.string(),
      state: z.string().optional(),
      due_date: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});
const mergeOutput = z.object({
  id: numericId,
  iid: numericId,
  project_id: numericId,
  title: z.string(),
  description: z.string().nullable().optional(),
  state: z.string(),
  draft: z.boolean().optional(),
  source_branch: z.string().optional(),
  target_branch: z.string().optional(),
  sha: z.string().optional(),
  merge_commit_sha: z.string().nullable().optional(),
  squash_commit_sha: z.string().nullable().optional(),
  detailed_merge_status: z.string().optional(),
  merge_user: user.nullable().optional(),
  author: user.optional(),
  assignees: z.array(user).optional(),
  reviewers: z.array(user).optional(),
  labels: z.array(z.string()).optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  merged_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  has_conflicts: z.boolean().optional(),
});
const pipelineOutput = z.object({
  id: numericId,
  iid: numericId.optional(),
  project_id: numericId.optional(),
  sha: z.string(),
  ref: z.string().nullable().optional(),
  status: z.string(),
  source: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  started_at: z.string().nullable().optional(),
  finished_at: z.string().nullable().optional(),
  duration: z.number().nullable().optional(),
  queued_duration: z.number().nullable().optional(),
  user: user.optional(),
});
const jobOutput = z.object({
  id: numericId,
  name: z.string(),
  status: z.string(),
  stage: z.string().optional(),
  ref: z.string().nullable().optional(),
  created_at: z.string().optional(),
  started_at: z.string().nullable().optional(),
  finished_at: z.string().nullable().optional(),
  duration: z.number().nullable().optional(),
  queued_duration: z.number().nullable().optional(),
  failure_reason: z.string().nullable().optional(),
  allow_failure: z.boolean().optional(),
  pipeline: pipelineOutput.optional(),
  runner: z
    .object({
      id: numericId,
      description: z.string().optional(),
      runner_type: z.string().optional(),
      is_shared: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  user: user.optional(),
});
const commitOutput = z.object({
  id: z.string(),
  short_id: z.string().optional(),
  title: z.string(),
  message: z.string().optional(),
  author_name: z.string().optional(),
  author_email: z.string().optional(),
  authored_date: z.string().optional(),
  committer_name: z.string().optional(),
  committed_date: z.string().optional(),
  created_at: z.string().optional(),
  parent_ids: z.array(z.string()).optional(),
  stats: z
    .object({ additions: z.number().int(), deletions: z.number().int(), total: z.number().int() })
    .optional(),
});
const noteOutput = z.object({
  id: numericId,
  body: z.string(),
  author: user.optional(),
  system: z.boolean().optional(),
  resolvable: z.boolean().optional(),
  resolved: z.boolean().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  noteable_id: numericId.optional(),
  noteable_iid: numericId.optional(),
  noteable_type: z.string().optional(),
});
const releaseOutput = z.object({
  tag_name: z.string(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  created_at: z.string().optional(),
  released_at: z.string().optional(),
  upcoming_release: z.boolean().optional(),
  author: user.optional(),
  commit: commitOutput.optional(),
});
const example = { project_id: "123" };
type Descriptor = {
  name: string;
  path: string;
  shape: Record<string, z.ZodType>;
  output: z.ZodType;
  example: z.JSONType;
  description: string;
  list?: boolean;
  method?: "POST" | "PUT";
  body?: string[];
};
const descriptors: Descriptor[] = [
  {
    name: "projects.list",
    path: "/projects",
    shape: {
      ...paging,
      membership: z.boolean().optional(),
      owned: z.boolean().optional(),
      archived: z.boolean().optional(),
      search: z.string().optional(),
      order_by: z
        .enum(["id", "name", "path", "created_at", "updated_at", "last_activity_at"])
        .optional(),
      sort: z.enum(["asc", "desc"]).optional(),
      visibility: z.enum(["public", "internal", "private"]).optional(),
    },
    output: projectOutput,
    list: true,
    example: {},
    description: "List visible projects with projected metadata; offset pagination only",
  },
  {
    name: "projects.get",
    path: "/projects/{project_id}",
    shape: project,
    output: projectOutput,
    example,
    description: "Read one project by its stable numeric ID",
  },
  {
    name: "issues.list",
    path: "/projects/{project_id}/issues",
    shape: {
      ...project,
      ...paging,
      state: z.enum(["opened", "closed", "all"]).optional(),
      issue_type: z.enum(["issue", "incident", "test_case", "task"]).optional(),
      labels: z.string().optional(),
      search: z.string().optional(),
      scope: z.enum(["created_by_me", "assigned_to_me", "all"]).optional(),
      order_by: z
        .enum([
          "created_at",
          "updated_at",
          "priority",
          "due_date",
          "relative_position",
          "label_priority",
          "milestone_due",
          "popularity",
          "weight",
        ])
        .optional(),
      sort: z.enum(["asc", "desc"]).optional(),
      created_after: z.iso.datetime({ offset: true }).optional(),
      updated_after: z.iso.datetime({ offset: true }).optional(),
    },
    output: issueOutput,
    list: true,
    example,
    description:
      "List supported REST issue records and documented issue types, not the complete GraphQL WorkItem widget model",
  },
  {
    name: "issues.get",
    path: "/projects/{project_id}/issues/{issue_iid}",
    shape: issue,
    output: issueOutput,
    example: { ...example, issue_iid: 1 },
    description: "Read an issue using its project-local IID",
  },
  {
    name: "issues.create",
    path: "/projects/{project_id}/issues",
    method: "POST",
    shape: {
      ...project,
      title: text.min(1),
      description: text.optional(),
      labels: z.string().optional(),
      assignee_ids: z.array(numericId).optional(),
      confidential: z.boolean().optional(),
      issue_type: z.enum(["issue", "incident", "test_case", "task"]).optional(),
    },
    body: ["title", "description", "labels", "assignee_ids", "confidential", "issue_type"],
    output: issueOutput,
    example: { ...example, title: "Investigate finding" },
    description: "Create one explicit issue without quick-action command lines or replay",
  },
  {
    name: "issues.update",
    path: "/projects/{project_id}/issues/{issue_iid}",
    method: "PUT",
    shape: {
      ...issue,
      title: text.min(1).optional(),
      description: text.optional(),
      labels: z.string().optional(),
      assignee_ids: z.array(numericId).optional(),
      confidential: z.boolean().optional(),
      state_event: z.enum(["close", "reopen"]).optional(),
    },
    body: ["title", "description", "labels", "assignee_ids", "confidential", "state_event"],
    output: issueOutput,
    example: { ...example, issue_iid: 1, state_event: "close" },
    description: "Update only explicitly supplied issue fields using the documented PUT endpoint",
  },
  {
    name: "notes.list",
    path: "/projects/{project_id}/issues/{issue_iid}/notes",
    shape: {
      ...issue,
      ...paging,
      sort: z.enum(["asc", "desc"]).optional(),
      order_by: z.enum(["created_at", "updated_at"]).optional(),
    },
    output: noteOutput,
    list: true,
    example: { ...example, issue_iid: 1 },
    description: "List issue discussion notes",
  },
  {
    name: "notes.create",
    path: "/projects/{project_id}/issues/{issue_iid}/notes",
    method: "POST",
    shape: { ...issue, body: text.min(1) },
    body: ["body"],
    output: noteOutput,
    example: { ...example, issue_iid: 1, body: "Finding reviewed" },
    description: "Create one issue note, excluding quick-action command lines",
  },
  {
    name: "notes.update",
    path: "/projects/{project_id}/issues/{issue_iid}/notes/{note_id}",
    method: "PUT",
    shape: { ...issue, note_id: numericId, body: text.min(1) },
    body: ["body"],
    output: noteOutput,
    example: { ...example, issue_iid: 1, note_id: 1, body: "Corrected finding" },
    description: "Update one explicit issue note without replay",
  },
  {
    name: "merge-requests.list",
    path: "/projects/{project_id}/merge_requests",
    shape: {
      ...project,
      ...paging,
      state: z.enum(["opened", "closed", "locked", "merged", "all"]).optional(),
      source_branch: z.string().optional(),
      target_branch: z.string().optional(),
      search: z.string().optional(),
      labels: z.string().optional(),
      order_by: z.enum(["created_at", "updated_at", "title"]).optional(),
      sort: z.enum(["asc", "desc"]).optional(),
    },
    output: mergeOutput,
    list: true,
    example,
    description:
      "List merge requests with detailed_merge_status and merge_user instead of deprecated equivalents",
  },
  {
    name: "merge-requests.get",
    path: "/projects/{project_id}/merge_requests/{merge_request_iid}",
    shape: mergeRequest,
    output: mergeOutput,
    example: { ...example, merge_request_iid: 1 },
    description: "Read a merge request using its project-local IID",
  },
  {
    name: "merge-requests.commits",
    path: "/projects/{project_id}/merge_requests/{merge_request_iid}/commits",
    shape: { ...mergeRequest, ...paging },
    output: commitOutput,
    list: true,
    example: { ...example, merge_request_iid: 1 },
    description: "Read merge request commit metadata",
  },
  {
    name: "merge-requests.pipelines",
    path: "/projects/{project_id}/merge_requests/{merge_request_iid}/pipelines",
    shape: { ...mergeRequest, ...paging },
    output: pipelineOutput,
    list: true,
    example: { ...example, merge_request_iid: 1 },
    description: "Read existing merge request pipelines without creating any",
  },
  {
    name: "pipelines.list",
    path: "/projects/{project_id}/pipelines",
    shape: {
      ...project,
      ...paging,
      ref: z.string().optional(),
      sha: sha.optional(),
      status: z
        .enum([
          "created",
          "waiting_for_resource",
          "preparing",
          "pending",
          "running",
          "success",
          "failed",
          "canceled",
          "skipped",
          "manual",
          "scheduled",
        ])
        .optional(),
      order_by: z.enum(["id", "status", "ref", "updated_at", "user_id"]).optional(),
      sort: z.enum(["asc", "desc"]).optional(),
    },
    output: pipelineOutput,
    list: true,
    example,
    description: "List pipeline status observations without dispatching jobs",
  },
  {
    name: "pipelines.get",
    path: "/projects/{project_id}/pipelines/{pipeline_id}",
    shape: { ...project, pipeline_id: numericId },
    output: pipelineOutput,
    example: { ...example, pipeline_id: 1 },
    description: "Read one pipeline by global pipeline ID",
  },
  {
    name: "pipelines.jobs",
    path: "/projects/{project_id}/pipelines/{pipeline_id}/jobs",
    shape: {
      ...project,
      pipeline_id: numericId,
      ...paging,
      include_retried: z.boolean().optional(),
    },
    output: jobOutput,
    list: true,
    example: { ...example, pipeline_id: 1 },
    description:
      "Read jobs for one pipeline; omit artifacts, traces, credentials and runner secrets",
  },
  {
    name: "jobs.list",
    path: "/projects/{project_id}/jobs",
    shape: { ...project, ...paging },
    output: jobOutput,
    list: true,
    example,
    description: "List projected job status and timing metadata",
  },
  {
    name: "jobs.get",
    path: "/projects/{project_id}/jobs/{job_id}",
    shape: { ...project, job_id: numericId },
    output: jobOutput,
    example: { ...example, job_id: 1 },
    description: "Read a job without token, trace or runner credential data",
  },
  {
    name: "commits.list",
    path: "/projects/{project_id}/repository/commits",
    shape: {
      ...project,
      ...paging,
      ref_name: z.string().optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(),
      with_stats: z.boolean().optional(),
      first_parent: z.boolean().optional(),
    },
    output: commitOutput,
    list: true,
    example,
    description: "Read commit metadata for the selected ref without fetching repository remotes",
  },
  {
    name: "commits.get",
    path: "/projects/{project_id}/repository/commits/{sha}",
    shape: { ...project, sha },
    output: commitOutput,
    example: { ...example, sha: "0123456789abcdef" },
    description: "Read one immutable commit using its SHA",
  },
  {
    name: "releases.list",
    path: "/projects/{project_id}/releases",
    shape: {
      ...project,
      ...paging,
      order_by: z.enum(["released_at", "created_at"]).optional(),
      sort: z.enum(["asc", "desc"]).optional(),
    },
    output: releaseOutput,
    list: true,
    example,
    description: "Read release metadata without asset or remote download URLs",
  },
  {
    name: "releases.get",
    path: "/projects/{project_id}/releases/{tag_name}",
    shape: { ...project, tag_name: tag },
    output: releaseOutput,
    example: { ...example, tag_name: "v1.0.0" },
    description: "Read one release by encoded tag name",
  },
];

function header(response: ProviderResponse, name: string) {
  return response.headers.find(([key]) => key.toLowerCase() === name)?.[1];
}
function nextPage(response: ProviderResponse, path: string, current: number): number | undefined {
  const next = header(response, "x-next-page");
  if (next !== undefined)
    return /^\d+$/.test(next) && Number.isSafeInteger(Number(next)) && Number(next) > current
      ? Number(next)
      : undefined;
  for (const part of (header(response, "link") ?? "").split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (!match?.[1]) continue;
    try {
      const url = new URL(match[1]);
      if (
        url.origin !== "https://gitlab.com" ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname !== `/api/v4${path.split("?")[0]}`
      )
        continue;
      const page = url.searchParams.get("page");
      if (
        page &&
        /^\d+$/.test(page) &&
        Number.isSafeInteger(Number(page)) &&
        Number(page) > current
      )
        return Number(page);
    } catch {
      /* Invalid provider continuations are not caller destinations. */
    }
  }
  return undefined;
}
function operation(descriptor: Descriptor) {
  const pathFields = [...descriptor.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  return defineOperation({
    name: `gitlab.${descriptor.name}`,
    contractMajor: 1,
    description: `${descriptor.description}. GitLab.com REST v4; one projected JSON response up to 8 MiB, no automatic pagination or retries.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options: z.strictObject({}),
    input: z.strictObject(descriptor.shape),
    output: z.strictObject({
      data: descriptor.list ? z.array(descriptor.output) : descriptor.output,
      pagination: z.strictObject({ nextPage: numericId.optional() }),
    }),
    example: descriptor.example,
    errors: [
      "gitlab-rate-limited",
      "gitlab-http-error",
      "gitlab-invalid-response",
      "gitlab-response-too-large",
    ],
    async run(context) {
      const route = descriptor.path.replace(/\{([^}]+)\}/g, (_, name: string) =>
        encodeURIComponent(String(context.input[name])),
      );
      const parameters = new URLSearchParams();
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(context.input)) {
        if (value === undefined || pathFields.includes(key)) continue;
        if (descriptor.body?.includes(key)) body[key] = value;
        else parameters.set(key, String(value));
      }
      if (descriptor.method && Object.keys(body).length === 0)
        throw new ServiceError(
          400,
          "invalid-request",
          "Supply at least one GitLab mutation field",
          { upstream: "not-sent" },
        );
      const path = `${route}${parameters.size ? `?${parameters}` : ""}`;
      const response = await context.upstream.request({
        host,
        path,
        method: descriptor.method ?? "GET",
        headers: [
          ["accept", "application/json"],
          ...(descriptor.method ? [["content-type", "application/json"] as [string, string]] : []),
        ],
        ...(descriptor.method ? { body: JSON.stringify(body) } : {}),
      });
      const raw = await readProviderJson(response, "GitLab");
      const parsed = (descriptor.list ? z.array(descriptor.output) : descriptor.output).safeParse(
        raw,
      );
      if (!parsed.success)
        throw new ServiceError(
          502,
          "gitlab-invalid-response",
          "GitLab returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      const next = descriptor.list
        ? nextPage(response, path, Number(context.input.page ?? 1))
        : undefined;
      return { data: parsed.data, pagination: next === undefined ? {} : { nextPage: next } };
    },
  });
}

export const gitlabProvider: ProviderPackage = {
  id: "gitlab",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
