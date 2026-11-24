import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const id = z.string().regex(/^\d{1,18}$/);
const issue = z.string().regex(/^(?:[A-Za-z][A-Za-z0-9_]*-\d+|\d{1,18})$/);
const options = z.strictObject({
  cloudId: z.uuid(),
  serviceDeskId: id.optional(),
  issueIdOrKey: issue.optional(),
});
const paging = {
  start: z.number().int().nonnegative().max(1000000).default(0),
  limit: z.number().int().min(1).max(100).default(50),
};
const date = z.object({
  epochMillis: z.number().int().optional(),
  iso8601: z.string().optional(),
  jira: z.string().optional(),
});
const duration = z.object({ millis: z.number().int() });
const cycle = z.object({
  startTime: date.optional(),
  stopTime: date.optional(),
  breachTime: date.optional(),
  breached: z.boolean().optional(),
  paused: z.boolean().optional(),
  withinCalendarHours: z.boolean().optional(),
  goalDuration: duration.optional(),
  elapsedTime: duration.optional(),
  remainingTime: duration.optional(),
});
const desk = z.object({
  id: z.string(),
  projectId: z.string().optional(),
  projectKey: z.string().optional(),
  projectName: z.string().optional(),
});
const type = z.object({
  id: z.string(),
  name: z.string(),
  serviceDeskId: z.string().optional(),
  issueTypeId: z.string().optional(),
  groupIds: z.array(z.string()).max(100).optional(),
  restrictionStatus: z.string().optional(),
});
const request = z.object({
  issueId: z.string(),
  issueKey: z.string(),
  requestTypeId: z.string().optional(),
  serviceDeskId: z.string().optional(),
  createdDate: date.optional(),
  currentStatus: z
    .object({
      status: z.string(),
      statusCategory: z.string().optional(),
      statusDate: date.optional(),
    })
    .optional(),
});
const sla = z.object({
  id: z.string(),
  name: z.string(),
  completedCycles: z.array(cycle).max(1000).optional(),
  ongoingCycle: cycle.optional(),
  slaDisplayFormat: z.string().optional(),
});
const queue = z.object({
  id: z.string(),
  name: z.string(),
  issueCount: z.number().int().nonnegative().optional(),
  fields: z.array(z.string()).max(100).optional(),
});
const queueIssue = z.object({
  id: z.string(),
  key: z.string(),
  fields: z
    .object({
      summary: z.string().optional(),
      status: z.object({ id: z.string().optional(), name: z.string().optional() }).optional(),
      priority: z.object({ id: z.string().optional(), name: z.string().optional() }).optional(),
      created: z.string().optional(),
      updated: z.string().optional(),
      duedate: z.string().nullable().optional(),
    })
    .optional(),
});
function operation(
  name:
    | "desks.list"
    | "request-types.list"
    | "requests.list"
    | "requests.slas"
    | "queues.list"
    | "queues.issues",
) {
  const row =
    name === "desks.list"
      ? desk
      : name === "request-types.list"
        ? type
        : name === "requests.list"
          ? request
          : name === "requests.slas"
            ? sla
            : name === "queues.list"
              ? queue
              : queueIssue;
  const input =
    name === "requests.slas"
      ? z.strictObject(paging)
      : name === "queues.issues"
        ? z.strictObject({ ...paging, queueId: id })
        : name === "queues.list"
          ? z.strictObject({ ...paging, includeCount: z.boolean().default(false) })
          : name === "requests.list"
            ? z.strictObject({
                ...paging,
                requestStatus: z
                  .enum(["OPEN_REQUESTS", "CLOSED_REQUESTS", "ALL_REQUESTS"])
                  .default("ALL_REQUESTS"),
                requestOwnership: z
                  .enum(["OWNED_REQUESTS", "PARTICIPATED_REQUESTS", "ALL_ORGANIZATIONS"])
                  .default("OWNED_REQUESTS"),
              })
            : name === "request-types.list"
              ? z.strictObject({ ...paging, searchQuery: z.string().min(1).max(255).optional() })
              : z.strictObject(paging);
  const page = z.object({
    size: z.number().int().nonnegative(),
    start: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    isLastPage: z.boolean(),
    values: z.array(row).max(100),
  });
  return defineOperation({
    name: `jira.jsm.${name}`,
    contractMajor: 1,
    description:
      "Read one Jira Service Management Cloud page using product-specific permissions; omit customer identities, free-text request fields and provider links.",
    requirements: {
      apiHosts: ["https://api.atlassian.com"],
      authentication: ["authorization_code", "static"],
      credentialPlacements: ["bearer", "basic"],
      connection: true,
    },
    options: options.refine(
      (o) =>
        name === "desks.list" || (name === "requests.slas" ? !!o.issueIdOrKey : !!o.serviceDeskId),
      "Bind a service desk",
    ),
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result: page,
      nextStart: z.number().int().nullable(),
    }),
    example: name === "queues.issues" ? { queueId: "1" } : {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams();
      for (const [k, value] of Object.entries(v))
        if (value !== undefined && k !== "issueIdOrKey" && k !== "queueId") q.set(k, String(value));
      const path =
        name === "desks.list"
          ? "/servicedesk"
          : name === "requests.list"
            ? "/request"
            : name === "requests.slas"
              ? `/request/${encodeURIComponent(options.issueIdOrKey!)}/sla`
              : `/servicedesk/${options.serviceDeskId}/${name === "request-types.list" ? "requesttype" : "queue"}${name === "queues.issues" ? `/${v.queueId}/issue` : ""}`;
      if (name === "requests.list") q.set("serviceDeskId", options.serviceDeskId!);
      const response = await upstream.request({
        host: "https://api.atlassian.com",
        path: `/ex/jira/${options.cloudId}/rest/servicedeskapi${path}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = page.safeParse(await readProviderJson(response, "JiraServiceManagement"));
      if (
        !parsed.success ||
        parsed.data.start !== v.start ||
        parsed.data.values.length > Number(v.limit) ||
        parsed.data.size !== parsed.data.values.length ||
        parsed.data.limit > Number(v.limit)
      )
        throw new ServiceError(
          502,
          "jira-jsm-invalid-response",
          "Jira Service Management returned an unexpected bounded page",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data;
      if (
        options.serviceDeskId &&
        (name === "requests.list" || name === "request-types.list") &&
        r.values.some(
          (row) => "serviceDeskId" in row && row.serviceDeskId !== options.serviceDeskId,
        )
      )
        throw new ServiceError(
          502,
          "jira-jsm-binding-mismatch",
          "Jira returned another service desk",
          { upstream: "may-have-been-sent" },
        );
      if (!r.isLastPage && r.values.length === 0)
        throw new ServiceError(
          502,
          "jira-jsm-nonadvancing-page",
          "Jira Service Management returned a nonadvancing page",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        result: r,
        nextStart: r.isLastPage ? null : r.start + r.size,
      };
    },
  });
}
export const jiraServiceManagementOperations = [
  operation("desks.list"),
  operation("request-types.list"),
  operation("requests.list"),
  operation("requests.slas"),
  operation("queues.list"),
  operation("queues.issues"),
];
