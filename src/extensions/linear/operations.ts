import { z } from "zod";
import { API_MAJOR, type ProviderPackage } from "../provider.ts";
import { linearAnalyticsOperations } from "./analytics.ts";
import { empty, graphql, id, issueFields, page, pageFields } from "./graphql.ts";
import { linearPortfolioOperations } from "./portfolio.ts";
import { linearResourceOperations } from "./resources.ts";

export { linearGraphqlOrigin, linearSchemaSource } from "./graphql.ts";

const issueChanges = {
  title: z.string().min(1).max(10000).optional(),
  description: z.string().max(100000).nullable().optional(),
  stateId: id.optional(),
  assigneeId: id.nullable().optional(),
  projectId: id.nullable().optional(),
  cycleId: id.nullable().optional(),
  priority: z.number().int().min(0).max(4).optional(),
};

export const linearProvider: ProviderPackage = {
  id: "linear",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    ...linearResourceOperations,
    ...linearPortfolioOperations,
    ...linearAnalyticsOperations,
    graphql(
      "viewer",
      empty,
      "query TdasViewer { viewer { id name email } }",
      {},
      "Read the connected Linear viewer. Inspect errors even on HTTP 200.",
    ),
    graphql(
      "teams.list",
      z.strictObject(page),
      `query TdasTeams($first: Int!, $after: String) { teams(first: $first, after: $after) { nodes { id key name } ${pageFields} } }`,
      { first: 25 },
      "Read one Linear teams page; pass pageInfo.endCursor as after.",
    ),
    graphql(
      "projects.list",
      z.strictObject(page),
      `query TdasProjects($first: Int!, $after: String) { projects(first: $first, after: $after) { nodes { id name url updatedAt } ${pageFields} } }`,
      { first: 25 },
      "Read one Linear projects page; no automatic pagination.",
    ),
    graphql(
      "issues.list",
      z.strictObject({ ...page, teamId: id.optional() }),
      `query TdasIssues($first: Int!, $after: String, $filter: IssueFilter) { issues(first: $first, after: $after, filter: $filter) { nodes { ${issueFields} } ${pageFields} } }`,
      { first: 25 },
      "Read one Linear issues page, optionally filtered to a team ID.",
      ({ teamId, ...paging }) => ({
        ...paging,
        ...(teamId ? { filter: { team: { id: { eq: teamId } } } } : {}),
      }),
    ),
    graphql(
      "states.list",
      z.strictObject({ ...page, teamId: id }),
      `query TdasStates($first: Int!, $after: String, $teamId: ID!) { workflowStates(first: $first, after: $after, filter: { team: { id: { eq: $teamId } } }) { nodes { id name type position } ${pageFields} } }`,
      { teamId: "team-id", first: 25 },
      "Read one page of a team's workflow states.",
    ),
    graphql(
      "cycles.list",
      z.strictObject({ ...page, teamId: id }),
      `query TdasCycles($first: Int!, $after: String, $teamId: ID!) { cycles(first: $first, after: $after, filter: { team: { id: { eq: $teamId } } }) { nodes { id name number startsAt endsAt } ${pageFields} } }`,
      { teamId: "team-id", first: 25 },
      "Read one page of a team's cycles.",
    ),
    graphql(
      "issues.create",
      z.strictObject({
        input: z.strictObject({ teamId: id, ...issueChanges, title: z.string().min(1).max(10000) }),
      }),
      `mutation TdasCreateIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${issueFields} } } }`,
      { input: { teamId: "team-id", title: "Example issue" } },
      "Create one issue. Requires issues:create or write access; inspect errors and payload success. Never retried.",
    ),
    graphql(
      "issues.update",
      z.strictObject({
        id,
        input: z
          .strictObject(issueChanges)
          .refine(
            (value) => Object.keys(value).length > 0,
            "At least one issue change is required",
          ),
      }),
      `mutation TdasUpdateIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${issueFields} } } }`,
      { id: "issue-id", input: { title: "Updated title" } },
      "Update one issue. Requires issues:create or write access; inspect errors and payload success. Never retried.",
    ),
    graphql(
      "comments.create",
      z.strictObject({
        input: z.strictObject({ issueId: id, body: z.string().min(1).max(100000) }),
      }),
      "mutation TdasCreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body url } } }",
      { input: { issueId: "issue-id", body: "Example comment" } },
      "Comment on one issue. Requires comments:create or write access; inspect errors and payload success. Never retried.",
    ),
  ],
};
