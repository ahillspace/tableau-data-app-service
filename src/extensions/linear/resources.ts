import { z } from "zod";
import { graphql, id, issueFields, page, pageFields } from "./graphql.ts";

const entityPage = z.strictObject({ id, ...page });
const labelFields =
  "id name color description isGroup archivedAt team { id key } parent { id name }";
const commentFields = "id body createdAt updatedAt editedAt url parent { id } user { id name }";
export const linearResourceOperations = [
  graphql(
    "issues.get",
    z.strictObject({ id }),
    `query TdasIssueReport($id: String!) { issue(id: $id) { ${issueFields} createdAt completedAt canceledAt archivedAt priority estimate dueDate team { id key name } project { id name } projectMilestone { id name targetDate } cycle { id number name startsAt endsAt } assignee { id name } } }`,
    { id: "issue-id" },
    "Read one issue reporting record and compact team/project/milestone/cycle relationships; comments and history are separate cursor pages.",
  ),
  graphql(
    "issues.history",
    entityPage,
    `query TdasIssueHistory($id: String!, $first: Int!, $after: String) { issue(id: $id) { id identifier history(first: $first, after: $after) { nodes { id createdAt updatedAt actor { id name } actorId fromStateId toStateId fromState { id name type } toState { id name type } fromAssigneeId toAssigneeId fromProjectId toProjectId fromCycleId toCycleId fromTeamId toTeamId fromPriority toPriority fromEstimate toEstimate fromDueDate toDueDate fromTitle toTitle addedLabelIds removedLabelIds updatedDescription archived trashed fromProjectMilestone { id name } toProjectMilestone { id name } } ${pageFields} } } }`,
    { id: "issue-id" },
    "Read one issue activity/history page preserving recorded before/after identifiers, nullable change fields and label deltas; not an immutable audit log or full description revision store.",
  ),
  graphql(
    "comments.list",
    entityPage,
    `query TdasIssueComments($id: String!, $first: Int!, $after: String) { issue(id: $id) { id comments(first: $first, after: $after) { nodes { ${commentFields} } ${pageFields} } } }`,
    { id: "issue-id" },
    "Read one issue comments page with Markdown body and compact user/parent metadata; does not mutate comments.",
  ),
  graphql(
    "comments.replies",
    entityPage,
    `query TdasCommentReplies($id: String!, $first: Int!, $after: String) { comment(id: $id) { id children(first: $first, after: $after) { nodes { ${commentFields} } ${pageFields} } } }`,
    { id: "comment-id" },
    "Read one comment thread reply page without unbounded recursive expansion.",
  ),
  graphql(
    "labels.list",
    z.strictObject({ ...page, teamId: id.optional(), includeArchived: z.boolean().default(false) }),
    `query TdasIssueLabels($first: Int!, $after: String, $filter: IssueLabelFilter, $includeArchived: Boolean!) { issueLabels(first: $first, after: $after, filter: $filter, includeArchived: $includeArchived) { nodes { ${labelFields} } ${pageFields} } }`,
    { first: 25 },
    "Read one issue-label page, optionally restricted to a team; a team filter excludes workspace-only labels.",
    ({ teamId, ...paging }) => ({
      ...paging,
      ...(teamId ? { filter: { team: { id: { eq: teamId } } } } : {}),
    }),
  ),
  graphql(
    "issues.labels",
    entityPage,
    `query TdasIssueLabelMembership($id: String!, $first: Int!, $after: String) { issue(id: $id) { id labels(first: $first, after: $after) { nodes { ${labelFields} } ${pageFields} } } }`,
    { id: "issue-id" },
    "Read one page of the issue current label membership; history added/removed IDs are deltas, not the current set.",
  ),
  graphql(
    "states.get",
    z.strictObject({ id }),
    "query TdasWorkflowState($id: String!) { workflowState(id: $id) { id name type color position description archivedAt team { id key name } } }",
    { id: "state-id" },
    "Read one workflow state with team/type/position; existing states.list enumerates one team state page.",
  ),
  graphql(
    "projects.get",
    z.strictObject({ id }),
    "query TdasProjectReport($id: String!) { project(id: $id) { id name url description createdAt updatedAt archivedAt startDate targetDate completedAt canceledAt progress status { id name type } } }",
    { id: "project-id" },
    "Read one project status, dates and progress record; progress is the native provider value, not recomputed from a partial issue page.",
  ),
  graphql(
    "projects.milestones",
    entityPage,
    `query TdasProjectMilestones($id: String!, $first: Int!, $after: String) { project(id: $id) { id projectMilestones(first: $first, after: $after) { nodes { id name status targetDate sortOrder progress createdAt updatedAt archivedAt } ${pageFields} } } }`,
    { id: "project-id" },
    "Read one project milestone page with dates/status/progress, preserving native enum and scalar semantics.",
  ),
  graphql(
    "projects.issues",
    entityPage,
    `query TdasProjectIssues($id: String!, $first: Int!, $after: String) { project(id: $id) { id issues(first: $first, after: $after) { nodes { ${issueFields} projectMilestone { id name } } ${pageFields} } } }`,
    { id: "project-id" },
    "Read one project issue page and compact milestone relationships; no all-project completion claim.",
  ),
  graphql(
    "cycles.get",
    z.strictObject({ id }),
    "query TdasCycleReport($id: String!) { cycle(id: $id) { id name number startsAt endsAt completedAt progress isActive isFuture isPast team { id key name } issueCountHistory completedIssueCountHistory scopeHistory completedScopeHistory inProgressScopeHistory } }",
    { id: "cycle-id" },
    "Read native cycle dates/progress and history arrays without inventing date alignment or recomputing burn metrics.",
  ),
  graphql(
    "cycles.issues",
    entityPage,
    `query TdasCycleIssues($id: String!, $first: Int!, $after: String) { cycle(id: $id) { id issues(first: $first, after: $after) { nodes { ${issueFields} priority estimate } ${pageFields} } } }`,
    { id: "cycle-id" },
    "Read one cycle issue page; existing cycles.list discovers cycles by team.",
  ),
];
