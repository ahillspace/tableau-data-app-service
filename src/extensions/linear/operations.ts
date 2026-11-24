import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const linearGraphqlOrigin = "https://api.linear.app";
/** Official Linear SDK schema verified when these documents were authored. */
export const linearSchemaSource =
  "https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql";
const id = z.string().min(1).max(256);
const page = {
  first: z.number().int().min(1).max(100).default(25),
  after: z.string().max(4096).optional(),
};
const empty = z.strictObject({});
const pageFields = "pageInfo { hasNextPage endCursor }";
const issueFields = "id identifier title url updatedAt state { id name }";
const wireEnvelope = z
  .object({
    data: z.record(z.string(), z.json()).nullable().optional(),
    errors: z
      .array(
        z
          .object({
            message: z.string(),
            path: z.array(z.union([z.string(), z.number().int()])).optional(),
            extensions: z.record(z.string(), z.json()).optional(),
          })
          .catchall(z.json()),
      )
      .min(1)
      .optional(),
  })
  .refine(
    (result) => result.data != null || result.errors !== undefined,
    "GraphQL data or errors required",
  );
const safeCodes = new Set([
  "RATELIMITED",
  "AUTHENTICATION_ERROR",
  "FORBIDDEN",
  "BAD_USER_INPUT",
  "INTERNAL_SERVER_ERROR",
  "GRAPHQL_VALIDATION_FAILED",
]);
const responseSchema = z.object({
  outcome: z.enum(["success", "partial", "error"]),
  httpStatus: z.number().int(),
  data: z.record(z.string(), z.json()).nullable(),
  errors: z.array(
    z.object({
      message: z.string(),
      path: z.array(z.union([z.string(), z.number().int()])).optional(),
      code: z.string().optional(),
    }),
  ),
});

function graphql<I extends z.ZodType>(
  name: string,
  input: I,
  query: string,
  example: z.JSONType,
  description: string,
  mapVariables?: (input: z.output<I>) => unknown,
) {
  return defineOperation({
    name: `linear.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [linearGraphqlOrigin], connection: true },
    options: empty,
    input,
    output: responseSchema,
    example,
    errors: [
      "linear-http-error",
      "linear-rate-limited",
      "linear-response-too-large",
      "linear-invalid-response",
    ],
    async run({ upstream, input: variables }) {
      const response = await upstream.request({
        host: linearGraphqlOrigin,
        method: "POST",
        path: "/graphql",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({
          query,
          variables: mapVariables ? mapVariables(variables) : variables,
        }),
      });
      // GraphQL request errors may arrive with HTTP 400. Preserve their envelope, not fake success.
      const result =
        response.status === 400
          ? await readProviderJsonBody(response, "Linear")
          : await readProviderJson(response, "Linear");
      const parsed = wireEnvelope.safeParse(result);
      if (!parsed.success || (response.status === 400 && !parsed.data.errors))
        throw new ServiceError(
          502,
          "linear-invalid-response",
          "Linear returned an invalid GraphQL envelope",
          { upstream: "may-have-been-sent" },
        );
      const errors = (parsed.data.errors ?? []).map((error) => ({
        message: "Linear GraphQL request failed",
        ...(error.path ? { path: error.path } : {}),
        ...(typeof error.extensions?.code === "string" && safeCodes.has(error.extensions.code)
          ? { code: error.extensions.code }
          : {}),
      }));
      const data = parsed.data.data ?? null;
      const refused =
        data &&
        Object.values(data).some(
          (value) =>
            value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            value.success === false,
        );
      if (refused && !errors.length)
        errors.push({
          message: "Linear mutation reported success false",
          code: "MUTATION_REJECTED",
        });
      return {
        outcome: errors.length
          ? data && !refused
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        httpStatus: response.status,
        data,
        errors,
      };
    },
  });
}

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
