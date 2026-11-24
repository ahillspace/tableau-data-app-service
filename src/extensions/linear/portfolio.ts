import { z } from "zod";
import { graphql, id, page, pageFields } from "./graphql.ts";

const entityPage = z.strictObject({ id, ...page });
const initiativeFields =
  "id name url createdAt updatedAt archivedAt status health startedAt completedAt targetDate";
const updateFields =
  "id createdAt updatedAt archivedAt editedAt health isStale commentCount url project { id name } user { id name }";
const relationFields =
  "id type createdAt updatedAt archivedAt issue { id identifier title } relatedIssue { id identifier title }";
export const linearPortfolioOperations = [
  graphql(
    "initiatives.list",
    z.strictObject({ ...page, includeArchived: z.boolean().default(false) }),
    `query TdasInitiativePortfolio($first: Int!, $after: String, $includeArchived: Boolean!) { initiatives(first: $first, after: $after, includeArchived: $includeArchived) { nodes { ${initiativeFields} } ${pageFields} } }`,
    { first: 25 },
    "Read one visible initiative/portfolio page with native status and health; no inferred rollup from partial projects.",
  ),
  graphql(
    "initiatives.get",
    z.strictObject({ id }),
    `query TdasInitiative($id: String!) { initiative(id: $id) { ${initiativeFields} } }`,
    { id: "initiative-id" },
    "Read one initiative record; permissions and workspace feature availability remain provider-controlled.",
  ),
  graphql(
    "initiatives.projects",
    z.strictObject({ id, ...page, includeSubInitiatives: z.boolean().default(false) }),
    `query TdasInitiativeProjects($id: String!, $first: Int!, $after: String, $includeSubInitiatives: Boolean!) { initiative(id: $id) { id projects(first: $first, after: $after, includeSubInitiatives: $includeSubInitiatives) { nodes { id name url progress startDate targetDate completedAt canceledAt status { id name type } } ${pageFields} } } }`,
    { id: "initiative-id" },
    "Read one initiative project page, optionally including sub-initiative projects; never claim complete portfolio coverage from one page.",
  ),
  graphql(
    "projects.updates",
    z.strictObject({ id, ...page, includeBody: z.boolean().default(false) }),
    `query TdasProjectUpdates($id: String!, $first: Int!, $after: String, $includeBody: Boolean!) { project(id: $id) { id projectUpdates(first: $first, after: $after) { nodes { ${updateFields} body @include(if: $includeBody) } ${pageFields} } } }`,
    { id: "project-id" },
    "Read one project status-update page; Markdown body is explicitly opt-in rather than fetched with every metadata report.",
  ),
  graphql(
    "project-updates.get",
    z.strictObject({ id, projectId: id.optional(), includeBody: z.boolean().default(false) }),
    `query TdasProjectUpdate($id: String!, $projectId: String, $includeBody: Boolean!) { projectUpdate(id: $id, projectId: $projectId) { ${updateFields} body @include(if: $includeBody) } }`,
    { id: "update-id" },
    "Read one project update, optionally resolved within its project; no comments/reactions or revision diffs expanded.",
  ),
  graphql(
    "milestones.get",
    z.strictObject({ id }),
    "query TdasProjectMilestone($id: String!) { projectMilestone(id: $id) { id name createdAt updatedAt archivedAt targetDate status progress sortOrder project { id name } } }",
    { id: "milestone-id" },
    "Read one milestone's native status/progress/target date; projects.milestones remains the paginated project enumeration.",
  ),
  graphql(
    "issues.relations",
    entityPage,
    `query TdasIssueRelations($id: String!, $first: Int!, $after: String) { issue(id: $id) { id relations(first: $first, after: $after) { nodes { ${relationFields} } ${pageFields} } } }`,
    { id: "issue-id" },
    "Read one outgoing issue-relation page, preserving source/target direction for blocks and duplicate links.",
  ),
  graphql(
    "issues.inverse-relations",
    entityPage,
    `query TdasIssueInverseRelations($id: String!, $first: Int!, $after: String) { issue(id: $id) { id inverseRelations(first: $first, after: $after) { nodes { ${relationFields} } ${pageFields} } } }`,
    { id: "issue-id" },
    "Read one incoming issue-relation page; do not reverse the meaning of source and target from the outgoing query.",
  ),
];
