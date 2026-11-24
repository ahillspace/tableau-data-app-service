import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const host = "https://api.atlassian.com";
const options = z.strictObject({ cloudId: z.uuid() });
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/);
const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const page = {
  startAt: z.number().int().nonnegative().default(0),
  maxResults: z.number().int().min(1).max(100).default(50),
};
const pageMeta = {
  startAt: z.number().int().nonnegative(),
  maxResults: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
  isLast: z.boolean().optional(),
};
const adf = z
  .object({ type: z.literal("doc"), version: z.literal(1), content: z.array(z.json()) })
  .catchall(z.json());
const actor = z.object({
  accountId: z.string().optional(),
  displayName: z.string().optional(),
  active: z.boolean().optional(),
});
const status = z.object({
  id: z.string(),
  name: z.string(),
  statusCategory: z
    .object({ id: z.number().int().optional(), key: z.string(), name: z.string().optional() })
    .optional(),
});
const compactIssue = z.object({
  id: z.string(),
  key: z.string().optional(),
  fields: z.object({ summary: z.string().optional(), status: status.optional() }).optional(),
});
const link = z.object({
  id: z.string(),
  type: z.object({ id: z.string(), name: z.string(), inward: z.string(), outward: z.string() }),
  inwardIssue: compactIssue.optional(),
  outwardIssue: compactIssue.optional(),
});
const version = z.object({
  id: z.string(),
  name: z.string(),
  archived: z.boolean().optional(),
  released: z.boolean().optional(),
  releaseDate: z.string().optional(),
  startDate: z.string().optional(),
  overdue: z.boolean().optional(),
});
const sprint = z.object({
  id: z.number().int(),
  name: z.string(),
  state: z.string(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  completeDate: z.string().optional(),
  originBoardId: z.number().int().optional(),
  goal: z.string().optional(),
});
const reportingIssue = z.object({
  id: z.string(),
  key: z.string(),
  fields: z.object({
    summary: z.string().optional(),
    status: status.optional(),
    issuetype: z.object({ id: z.string(), name: z.string() }).optional(),
    project: z.object({ id: z.string(), key: z.string(), name: z.string() }).optional(),
    priority: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
    created: z.string().optional(),
    updated: z.string().optional(),
    resolutiondate: z.string().nullable().optional(),
    sprint: sprint.nullable().optional(),
    closedSprints: z.array(sprint).optional(),
    flagged: z.boolean().optional(),
  }),
});
const softwareFields =
  "summary,status,issuetype,project,priority,created,updated,resolutiondate,sprint,closedSprints,flagged";
function read<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  root: "api/3" | "agile/1.0" | "software/1.0",
  input: I,
  result: O,
  route: (v: z.output<I>) => { path: string; query?: Record<string, unknown>; body?: unknown },
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `jira.${name}`,
    contractMajor: 1,
    description,
    requirements: {
      apiHosts: [host],
      authentication: ["static", "authorization_code"],
      connection: true,
    },
    options,
    input,
    output: result,
    example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run({ upstream, input, options }) {
      const req = route(input);
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(req.query ?? {}))
        if (v !== undefined) q.set(k, Array.isArray(v) ? v.join(",") : String(v));
      const response = await upstream.request({
        method: req.body === undefined ? "GET" : "POST",
        host,
        path: `/ex/jira/${options.cloudId}/rest/${root}${req.path}${q.size ? `?${q}` : ""}`,
        headers: [
          ["accept", "application/json"],
          ...(req.body === undefined
            ? []
            : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      });
      const body = await readProviderJson(response);
      const parsed = result.safeParse(body);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Jira returned unexpected resource reporting data",
          { upstream: "may-have-been-sent" },
        );
      const bound = (input as { maxResults?: number }).maxResults;
      const payload = parsed.data as Record<string, unknown>;
      if (
        name === "issues.changelogs.bulk" &&
        bound !== undefined &&
        (payload.issueChangeLogs as { changeHistories: unknown[] }[]).reduce(
          (n, g) => n + g.changeHistories.length,
          0,
        ) > bound
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Jira exceeded the requested bulk history page",
          { upstream: "may-have-been-sent" },
        );
      if (
        bound !== undefined &&
        ["values", "issues", "comments", "worklogs"].some(
          (key) => Array.isArray(payload[key]) && payload[key].length > bound,
        )
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Jira exceeded the requested reporting page",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data as z.input<O>;
    },
  });
}
const changelog = z.object({
  id: z.string(),
  created: z.string(),
  author: actor.optional(),
  items: z
    .array(
      z.object({
        field: z.string().optional(),
        fieldId: z.string().optional(),
        fieldtype: z.string().optional(),
        from: z.string().nullable().optional(),
        fromString: z.string().nullable().optional(),
        to: z.string().nullable().optional(),
        toString: z.string().nullable().optional(),
      }),
    )
    .max(1000),
});
const tokenPage = {
  maxResults: z.number().int().min(1).max(100).default(50),
  nextPageToken: z.string().min(1).max(4096).optional(),
  reconcileIssues: z.array(z.number().int().positive()).max(50).optional(),
  jql: z.string().max(10000).optional(),
};
const issuePage = z.object({
  issues: z.array(reportingIssue).max(100),
  isLast: z.boolean().optional(),
  nextPageToken: z.string().nullable().optional(),
});
export const jiraResourceOperations = [
  read(
    "issues.changelogs.bulk",
    "api/3",
    z.strictObject({
      issueIdsOrKeys: z.array(id).min(1).max(100),
      fieldIds: z
        .array(z.string().min(1).max(255))
        .max(10)
        .refine((v) => new Set(v).size === v.length)
        .optional(),
      maxResults: z.number().int().min(1).max(1000).default(100),
      nextPageToken: z.string().min(1).max(4096).optional(),
    }),
    z.object({
      issueChangeLogs: z
        .array(z.object({ issueId: z.string(), changeHistories: z.array(changelog).max(1000) }))
        .max(100),
      nextPageToken: z.string().nullable().optional(),
    }),
    (body) => ({ path: "/changelog/bulkfetch", body }),
    { issueIdsOrKeys: ["DEMO-1"], fieldIds: ["status"] },
    "Read one oldest-first bulk changelog page; at most100 issues/1000 histories locally, with an opaque continuation token and selected field IDs.",
  ),
  read(
    "versions.get",
    "api/3",
    z.strictObject({ versionId: id }),
    version,
    (v) => ({ path: `/version/${v.versionId}` }),
    { versionId: "10000" },
    "Read one release/version state and dates without changing the release.",
  ),
  read(
    "software.boards.backlog",
    "software/1.0",
    z.strictObject({ boardId: numericId, ...tokenPage }),
    issuePage,
    ({ boardId, ...query }) => ({
      path: `/board/${boardId}/backlog`,
      query: { ...query, fields: softwareFields },
    }),
    { boardId: 1 },
    "Read one enhanced backlog issue page through the current Software endpoint, without moving or ranking issues.",
  ),
  read(
    "software.boards.sprint-issues",
    "software/1.0",
    z.strictObject({ boardId: numericId, sprintId: numericId, ...tokenPage }),
    issuePage,
    ({ boardId, sprintId, ...query }) => ({
      path: `/board/${boardId}/sprint/${sprintId}/issue`,
      query: { ...query, fields: softwareFields },
    }),
    { boardId: 1, sprintId: 1 },
    "Read one enhanced issue page for a sprint within the selected board context; no sprint membership change.",
  ),
  read(
    "software.boards.versions",
    "agile/1.0",
    z.strictObject({ boardId: numericId, ...page, released: z.boolean().optional() }),
    z.object({
      ...pageMeta,
      values: z
        .array(
          z.object({
            id: z.number().int(),
            name: z.string(),
            projectId: z.number().int().optional(),
            released: z.boolean().optional(),
            archived: z.boolean().optional(),
            releaseDate: z.string().optional(),
          }),
        )
        .max(100),
    }),
    ({ boardId, ...query }) => ({ path: `/board/${boardId}/version`, query }),
    { boardId: 1 },
    "Read one board-associated version/release page, optionally filtered by released state.",
  ),

  read(
    "issues.changelog",
    "api/3",
    z.strictObject({ issueIdOrKey: id, ...page }),
    z.object({
      ...pageMeta,
      values: z.array(changelog).max(100),
    }),
    ({ issueIdOrKey, ...query }) => ({ path: `/issue/${issueIdOrKey}/changelog`, query }),
    { issueIdOrKey: "DEMO-1" },
    "Read one oldest-first page of issue change history and field before/after values; permission-filtered and potentially sensitive.",
  ),
  read(
    "comments.list",
    "api/3",
    z.strictObject({
      issueIdOrKey: id,
      ...page,
      orderBy: z.enum(["created", "-created", "+created"]).default("created"),
    }),
    z.object({
      ...pageMeta,
      comments: z.array(
        z.object({
          id: z.string(),
          body: adf.optional(),
          author: actor.optional(),
          created: z.string().optional(),
          updated: z.string().optional(),
        }),
      ),
    }),
    ({ issueIdOrKey, ...query }) => ({ path: `/issue/${issueIdOrKey}/comment`, query }),
    { issueIdOrKey: "DEMO-1" },
    "Read one page of visible issue comments with ADF bodies and compact author metadata; does not add or edit comments.",
  ),
  read(
    "worklogs.list",
    "api/3",
    z
      .strictObject({
        issueIdOrKey: id,
        ...page,
        startedAfter: z.number().int().nonnegative().optional(),
        startedBefore: z.number().int().nonnegative().optional(),
      })
      .refine(
        (v) =>
          v.startedAfter === undefined ||
          v.startedBefore === undefined ||
          v.startedAfter < v.startedBefore,
        "Worklog timestamp bounds must be ordered",
      ),
    z.object({
      ...pageMeta,
      worklogs: z.array(
        z.object({
          id: z.string(),
          issueId: z.string().optional(),
          timeSpentSeconds: z.number().int().nonnegative(),
          started: z.string().optional(),
          created: z.string().optional(),
          updated: z.string().optional(),
          comment: adf.optional(),
          author: actor.optional(),
        }),
      ),
    }),
    ({ issueIdOrKey, ...query }) => ({ path: `/issue/${issueIdOrKey}/worklog`, query }),
    { issueIdOrKey: "DEMO-1" },
    "Read one visible worklog page; optional started bounds are Unix epoch milliseconds, not seconds.",
  ),
  read(
    "projects.versions",
    "api/3",
    z.strictObject({
      projectIdOrKey: id,
      ...page,
      query: z.string().max(255).optional(),
      status: z.enum(["released", "unreleased", "archived"]).optional(),
      orderBy: z
        .enum(["name", "-name", "releaseDate", "-releaseDate", "sequence", "-sequence"])
        .optional(),
    }),
    z.object({ ...pageMeta, values: z.array(version) }),
    ({ projectIdOrKey, ...query }) => ({ path: `/project/${projectIdOrKey}/version`, query }),
    { projectIdOrKey: "DEMO" },
    "Read one project version page with release/archival dates and state; no version changes.",
  ),
  read(
    "issues.links",
    "api/3",
    z.strictObject({ issueIdOrKey: id }),
    z.object({
      id: z.string(),
      key: z.string().optional(),
      fields: z.object({ issuelinks: z.array(link).optional() }),
    }),
    (v) => ({ path: `/issue/${v.issueIdOrKey}`, query: { fields: "issuelinks" } }),
    { issueIdOrKey: "DEMO-1" },
    "Read visible inward/outward issue links using only the issue-link field; does not create or delete links.",
  ),
  read(
    "issues.transitions",
    "api/3",
    z.strictObject({ issueIdOrKey: id }),
    z.object({
      transitions: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          to: status.optional(),
          hasScreen: z.boolean().optional(),
          isGlobal: z.boolean().optional(),
          isInitial: z.boolean().optional(),
          isAvailable: z.boolean().optional(),
        }),
      ),
    }),
    (v) => ({ path: `/issue/${v.issueIdOrKey}/transitions` }),
    { issueIdOrKey: "DEMO-1" },
    "Discover currently available transitions under the caller permissions; discovery does not execute a transition.",
  ),
  read(
    "software.boards.list",
    "agile/1.0",
    z.strictObject({
      ...page,
      type: z.enum(["scrum", "kanban", "simple"]).optional(),
      name: z.string().max(255).optional(),
      projectKeyOrId: id.optional(),
    }),
    z.object({
      ...pageMeta,
      values: z.array(z.object({ id: z.number().int(), name: z.string(), type: z.string() })),
    }),
    (query) => ({ path: "/board", query }),
    {},
    "Read one visible Jira Software board page; requires Software-specific scopes beyond default platform read access.",
  ),
  read(
    "software.sprints.list",
    "agile/1.0",
    z.strictObject({
      boardId: numericId,
      ...page,
      state: z
        .array(z.enum(["active", "future", "closed"]))
        .min(1)
        .max(3)
        .optional(),
    }),
    z.object({ ...pageMeta, values: z.array(sprint) }),
    ({ boardId, ...query }) => ({ path: `/board/${boardId}/sprint`, query }),
    { boardId: 1 },
    "Read one board sprint page with comma-joined state filtering; unsupported boards and permission failures stay explicit.",
  ),
  read(
    "software.boards.issues",
    "software/1.0",
    z.strictObject({ boardId: numericId, ...tokenPage }),
    issuePage,
    ({ boardId, ...query }) => ({
      path: `/board/${boardId}/issue`,
      query: { ...query, fields: softwareFields },
    }),
    { boardId: 1 },
    "Read one token page of fixed issue reporting fields from the current Software board endpoint, replacing deprecated agile issue routes.",
  ),
  read(
    "software.sprints.issues",
    "software/1.0",
    z.strictObject({ sprintId: numericId, ...tokenPage }),
    issuePage,
    ({ sprintId, ...query }) => ({
      path: `/sprint/${sprintId}/issue`,
      query: { ...query, fields: softwareFields },
    }),
    { sprintId: 1 },
    "Read one token page of fixed issue reporting fields for a sprint through the current Software endpoint; no sprint membership changes.",
  ),
];
