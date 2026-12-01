import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { defineOperation } from "../provider.ts";
import { graphql, id, page, pageFields } from "./graphql.ts";

const date = z.string().nullable();
const state = z.object({ id: z.string(), name: z.string(), type: z.string() }).nullable();
const entityPage = z.strictObject({ id, ...page });
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
function connection<T extends z.ZodType>(row: T) {
  return z.object({ nodes: z.array(row).max(100), pageInfo });
}
function report<I extends z.ZodType>(
  name: string,
  input: I,
  query: string,
  shape: z.ZodType,
  description: string,
) {
  const base = graphql(name, input, query, { id: "entity-id" }, description);
  const output = z.object({
    httpStatus: z.number().int(),
    outcome: z.enum(["success", "partial", "error", "unavailable"]),
    data: shape.nullable(),
    errors: z.array(
      z.object({
        message: z.string(),
        code: z.string().optional(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
      }),
    ),
  });
  return defineOperation({
    ...base,
    input,
    output,
    async run(context) {
      const raw = (await base.run(context)) as {
        httpStatus: number;
        outcome: "success" | "partial" | "error";
        data: unknown;
        errors: {
          message: string;
          code?: string;
          path?: (string | number)[];
        }[];
      };
      const parsed = output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "linear-analytics-invalid-response",
          "Linear returned an unexpected bounded analytics report",
          { upstream: "may-have-been-sent" },
        );
      const v = context.input as { id: string; first?: number };
      const data = parsed.data.data as Record<string, unknown> | null;
      for (const [rootName, root] of Object.entries(data ?? {})) {
        if (root && typeof root === "object") {
          const r = root as Record<string, unknown>;
          if (Array.isArray(r.nodes) && v.first !== undefined && r.nodes.length > v.first)
            throw new ServiceError(
              502,
              "linear-analytics-page-bound",
              "Linear exceeded the requested page",
              { upstream: "may-have-been-sent" },
            );
          if (
            Array.isArray(r.nodes) &&
            name === "issues.customer-requests" &&
            r.nodes.some(
              (row: { issue?: { id: string } | null }) => row.issue && row.issue.id !== v.id,
            )
          )
            throw new ServiceError(
              502,
              "linear-analytics-binding-mismatch",
              "Linear returned another issue's customer request",
              { upstream: "may-have-been-sent" },
            );
          if (
            r.id !== undefined &&
            r.id !== v.id &&
            !(rootName === "issue" && r.identifier === v.id)
          )
            throw new ServiceError(
              502,
              "linear-analytics-binding-mismatch",
              "Linear returned another entity",
              { upstream: "may-have-been-sent" },
            );
          for (const field of Object.values(r)) {
            if (
              field &&
              typeof field === "object" &&
              "nodes" in field &&
              Array.isArray(field.nodes) &&
              v.first !== undefined &&
              field.nodes.length > v.first
            )
              throw new ServiceError(
                502,
                "linear-analytics-page-bound",
                "Linear exceeded the requested connection page",
                { upstream: "may-have-been-sent" },
              );
          }
        }
      }
      const hasRoot = Object.values(data ?? {}).some((value) => value !== null);
      return {
        ...parsed.data,
        outcome: !hasRoot
          ? parsed.data.errors.length
            ? ("error" as const)
            : ("unavailable" as const)
          : parsed.data.outcome,
      };
    },
  });
}
const sla = z.object({
  issue: z
    .object({
      id: z.string(),
      identifier: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      estimate: z.number().nullable(),
      startedAt: date,
      completedAt: date,
      canceledAt: date,
      startedTriageAt: date,
      triagedAt: date,
      slaStartedAt: date,
      slaBreachesAt: date,
      slaHighRiskAt: date,
      slaMediumRiskAt: date,
      slaType: z.string().nullable(),
      state,
    })
    .nullable(),
});
const spans = z.object({
  issue: z
    .object({
      id: z.string(),
      identifier: z.string(),
      stateHistory: connection(
        z.object({
          id: z.string(),
          stateId: z.string(),
          startedAt: z.string(),
          endedAt: date,
          state,
        }),
      ),
    })
    .nullable(),
});
const health = z.object({
  project: z
    .object({
      id: z.string(),
      name: z.string(),
      health: z.string().nullable(),
      healthUpdatedAt: date,
      progress: z.number(),
      scope: z.number(),
      startedAt: date,
      completedAt: date,
      canceledAt: date,
      targetDate: date,
      status: z.object({ id: z.string(), name: z.string(), type: z.string() }),
    })
    .nullable(),
});
const needs = z.object({
  customerNeeds: connection(
    z.object({
      id: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      archivedAt: date,
      priority: z.number(),
      issue: z.object({ id: z.string(), identifier: z.string() }).nullable(),
      project: z.object({ id: z.string(), name: z.string() }).nullable(),
      customer: z.object({ id: z.string() }).nullable(),
    }),
  ),
});
export const linearAnalyticsOperations = [
  report(
    "issues.sla",
    z.strictObject({ id }),
    "query TdasIssueSla($id:String!){issue(id:$id){id identifier createdAt updatedAt estimate startedAt completedAt canceledAt startedTriageAt triagedAt slaStartedAt slaBreachesAt slaHighRiskAt slaMediumRiskAt slaType state{id name type}}}",
    sla,
    "Read typed current issue/SLA/triage timestamps and estimate without deriving an SLA breach or reconstructing time in state.",
  ),
  report(
    "issues.state-history",
    entityPage,
    `query TdasIssueStateSpans($id:String!,$first:Int!,$after:String){issue(id:$id){id identifier stateHistory(first:$first,after:$after){nodes{id stateId startedAt endedAt state{id name type}} ${pageFields}}}}`,
    spans,
    "Read one typed issue state-span connection with nullable ongoing end time; no fabricated duration or immutable audit guarantee.",
  ),
  report(
    "projects.health",
    z.strictObject({ id }),
    "query TdasProjectHealth($id:String!){project(id:$id){id name health healthUpdatedAt progress scope startedAt completedAt canceledAt targetDate status{id name type}}}",
    health,
    "Read typed native project health, progress and scope; existing milestones and update reports remain separate connections.",
  ),
  report(
    "issues.customer-requests",
    entityPage,
    `query TdasIssueCustomerRequests($id:ID!,$first:Int!,$after:String){customerNeeds(first:$first,after:$after,filter:{issue:{id:{eq:$id}}}){nodes{id createdAt updatedAt archivedAt priority issue{id identifier} project{id name} customer{id}} ${pageFields}}}`,
    needs,
    "Read one issue-filtered customer request metadata page without request text, attachment URLs, customer names or contact profiles.",
  ),
];
