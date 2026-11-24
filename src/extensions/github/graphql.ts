import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderOperation } from "../provider.ts";

const login = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
const repo = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,100}$/)
  .refine((v) => v !== "." && v !== "..");
const number = z.number().int().positive().max(2147483647);
const cursor = z.string().min(1).max(8192).optional();
const page = { first: z.number().int().min(1).max(100).default(25), after: cursor };
const projectOptions = z
  .strictObject({
    owner: login,
    ownerType: z.enum(["organization", "user"]),
    projectNumber: number,
    fieldNames: z.array(z.string().min(1).max(255)).max(20).default([]),
  })
  .refine(
    (v) => new Set(v.fieldNames).size === v.fieldNames.length,
    "Field names must be distinct",
  );
const repoOptions = z.strictObject({ owner: login, repository: repo });
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const connection = <T extends z.ZodType>(node: T, max = 100) =>
  z.object({
    totalCount: z.number().int().nonnegative().optional(),
    nodes: z.array(node.nullable()).max(max),
    pageInfo,
  });
const small = z.string().max(32768);
const fieldValue = z.object({
  __typename: z.string(),
  text: small.nullable().optional(),
  number: z.number().finite().nullable().optional(),
  date: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  optionId: z.string().nullable().optional(),
  title: z.string().optional(),
  iterationId: z.string().optional(),
  duration: z.number().int().optional(),
  startDate: z.string().optional(),
});
const iteration = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  duration: z.number().int(),
});
const field = z.object({
  __typename: z.string(),
  id: z.string().optional(),
  name: z.string().optional(),
  dataType: z.string().optional(),
  options: z
    .array(z.object({ id: z.string(), name: z.string(), color: z.string().optional() }))
    .max(1000)
    .optional(),
  configuration: z
    .object({
      duration: z.number().int(),
      startDay: z.number().int(),
      iterations: z.array(iteration).max(1000),
      completedIterations: z.array(iteration).max(1000),
    })
    .optional(),
});
const content = z.object({
  __typename: z.string(),
  id: z.string().optional(),
  number: number.optional(),
  title: small.optional(),
  state: z.string().optional(),
  url: z.string().optional(),
  repository: z.object({ nameWithOwner: z.string() }).optional(),
});
const item = z.object({
  id: z.string(),
  type: z.string(),
  isArchived: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  content: content.nullable(),
  contentAvailability: z.enum(["available", "unavailable"]),
  selectedValues: z
    .array(z.object({ fieldName: z.string(), value: fieldValue.nullable() }))
    .max(20),
});
const project = z.object({
  id: z.string(),
  number,
  title: small.optional(),
  url: z.string().optional(),
  closed: z.boolean().optional(),
  public: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  fields: connection(field).optional(),
  items: connection(item, 50).optional(),
});
const category = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().optional(),
  isAnswerable: z.boolean().optional(),
});
const discussion = z.object({
  id: z.string(),
  number,
  title: small,
  url: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  locked: z.boolean().optional(),
  closed: z.boolean().optional(),
  answerChosenAt: z.string().nullable().optional(),
  category: category.optional(),
  comments: z.object({ totalCount: z.number().int().nonnegative() }).optional(),
});
const data = z.object({
  owner: z.object({ projectV2: project.nullable() }).nullable().optional(),
  repository: z
    .object({
      id: z.string().optional(),
      nameWithOwner: z.string().optional(),
      hasDiscussionsEnabled: z.boolean().optional(),
      discussionCategories: connection(category).optional(),
      discussions: connection(discussion).optional(),
      discussion: discussion.nullable().optional(),
    })
    .nullable()
    .optional(),
});
const envelope = z.object({
  data: data.nullable().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        type: z.string().optional(),
        path: z.array(z.union([z.string(), z.number().int()])).optional(),
      }),
    )
    .min(1)
    .max(100)
    .optional(),
});
const output = z.object({
  httpStatus: z.number().int(),
  outcome: z.enum(["success", "partial", "error", "unavailable"]),
  data: data.nullable(),
  errors: z.array(
    z.object({
      message: z.string(),
      type: z
        .enum(["FORBIDDEN", "NOT_FOUND", "RATE_LIMITED", "UNAUTHORIZED", "UNKNOWN"])
        .optional(),
    }),
  ),
});
const paging = "pageInfo { hasNextPage endCursor }";
const projectFields = "id number title url closed public createdAt updatedAt";
const valueFragments =
  "__typename ... on ProjectV2ItemFieldTextValue { text } ... on ProjectV2ItemFieldNumberValue { number } ... on ProjectV2ItemFieldDateValue { date } ... on ProjectV2ItemFieldSingleSelectValue { name optionId } ... on ProjectV2ItemFieldIterationValue { title iterationId startDate duration }";
const discussionFields =
  "id number title url createdAt updatedAt locked closed answerChosenAt category { id name slug isAnswerable } comments { totalCount }";
function normalize(raw: unknown, names: string[]) {
  if (!raw || typeof raw !== "object") return raw;
  const r = raw as { data?: { owner?: { projectV2?: { items?: { nodes?: unknown[] } } } } };
  const nodes = r.data?.owner?.projectV2?.items?.nodes;
  if (nodes !== undefined && !Array.isArray(nodes)) return raw;
  for (const value of nodes ?? []) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    row.contentAvailability = row.content == null ? "unavailable" : "available";
    if (row.content && typeof row.content === "object") {
      const c = row.content as Record<string, unknown>;
      if (c.issueState !== undefined || c.pullRequestState !== undefined)
        c.state = c.issueState ?? c.pullRequestState;
    }
    row.selectedValues = names.map((fieldName, index) => ({
      fieldName,
      value: row[`field${index}`] ?? null,
    }));
  }
  return raw;
}
function operation(
  kind:
    | "projects-v2.get"
    | "projects-v2.fields"
    | "projects-v2.items"
    | "discussions.categories"
    | "discussions.list"
    | "discussions.get",
): ProviderOperation {
  const isProject = kind.startsWith("projects-v2");
  return defineOperation({
    name: `github.${kind}`,
    contractMajor: 1,
    description:
      "Read one approved GitHub.com Projects v2 or Discussions GraphQL report with explicit connection bounds and safe partial errors; no mutations.",
    requirements: {
      apiHosts: ["https://api.github.com"],
      authentication: ["static", "authorization_code", "signed_jwt_exchange"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    options: isProject ? projectOptions : repoOptions,
    input:
      kind === "projects-v2.get"
        ? z.strictObject({})
        : kind === "projects-v2.items"
          ? z.strictObject({
              first: z.number().int().min(1).max(50).default(25),
              after: cursor,
              archived: z.boolean().default(false),
            })
          : kind === "discussions.get"
            ? z.strictObject({ number })
            : kind === "discussions.list"
              ? z.strictObject({
                  ...page,
                  categoryId: z.string().min(1).max(256).optional(),
                  answered: z.boolean().optional(),
                })
              : z.strictObject(page),
    output,
    example: kind === "discussions.get" ? { number: 1 } : {},
    async run({ input, options, upstream }) {
      const config = options as z.output<typeof projectOptions> & z.output<typeof repoOptions>;
      const v = input as {
        first?: number;
        after?: string;
        archived?: boolean;
        number?: number;
        categoryId?: string;
        answered?: boolean;
      };
      let query: string;
      let variables: Record<string, unknown> = { ...input, owner: config.owner };
      if (isProject) {
        variables.number = config.projectNumber;
        const root = `owner:${config.ownerType}(login:$owner){ projectV2(number:$number)`;
        let fields = projectFields;
        if (kind === "projects-v2.fields")
          fields += ` fields(first:$first,after:$after){ nodes { __typename ... on ProjectV2Field { id name dataType } ... on ProjectV2SingleSelectField { id name dataType options { id name color } } ... on ProjectV2IterationField { id name dataType configuration { duration startDay iterations { id title startDate duration } completedIterations { id title startDate duration } } } } ${paging} }`;
        if (kind === "projects-v2.items")
          fields += ` items(first:$first,after:$after,archivedStates:$archivedStates){ totalCount nodes { id type isArchived createdAt updatedAt content { __typename ... on Issue { id number title issueState:state url repository { nameWithOwner } } ... on PullRequest { id number title pullRequestState:state url repository { nameWithOwner } } ... on DraftIssue { id title } } ${config.fieldNames.map((name, index) => `field${index}:fieldValueByName(name:${JSON.stringify(name)}){${valueFragments}}`).join(" ")} } ${paging} }`;
        query = `query TdasProject($owner:String!,$number:Int!${kind === "projects-v2.get" ? "" : ",$first:Int!,$after:String"}${kind === "projects-v2.items" ? ",$archivedStates:[ProjectV2ItemArchivedState!]" : ""}){${root}{${fields}}}}`;
        if (kind === "projects-v2.items") {
          delete variables.archived;
          variables.archivedStates = v.archived ? ["ARCHIVED", "NOT_ARCHIVED"] : ["NOT_ARCHIVED"];
        }
      } else {
        variables.repository = config.repository;
        const selection =
          kind === "discussions.categories"
            ? `discussionCategories(first:$first,after:$after){nodes{id name slug isAnswerable}${paging}}`
            : kind === "discussions.get"
              ? `discussion(number:$number){${discussionFields}}`
              : `discussions(first:$first,after:$after,categoryId:$categoryId,answered:$answered,orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{${discussionFields}}${paging}}`;
        query = `query TdasDiscussions($owner:String!,$repository:String!${kind === "discussions.get" ? ",$number:Int!" : ",$first:Int!,$after:String"}${kind === "discussions.list" ? ",$categoryId:ID,$answered:Boolean" : ""}){repository(owner:$owner,name:$repository){id nameWithOwner hasDiscussionsEnabled ${selection}}}`;
      }
      const response = await upstream.request({
        host: "https://api.github.com",
        path: "/graphql",
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json"],
        ],
        body: JSON.stringify({ query, variables }),
      });
      const raw =
        response.status === 400
          ? await readProviderJsonBody(response, "GitHubGraphQL")
          : await readProviderJson(response, "GitHubGraphQL");
      const parsed = envelope.safeParse(normalize(raw, isProject ? config.fieldNames : []));
      if (!parsed.success || (!parsed.data.data && !parsed.data.errors))
        throw new ServiceError(
          502,
          "github-graphql-invalid-response",
          "GitHub returned an unexpected bounded GraphQL report",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data;
      const rootPresent = isProject
        ? r.data && Object.hasOwn(r.data, "owner")
        : r.data && Object.hasOwn(r.data, "repository");
      if ((!r.errors && !rootPresent) || (response.status === 400 && !r.errors))
        throw new ServiceError(
          502,
          "github-graphql-invalid-response",
          "GitHub omitted the requested GraphQL root",
          { upstream: "may-have-been-sent" },
        );
      if (
        isProject &&
        r.data?.owner?.projectV2 &&
        r.data.owner.projectV2.number !== config.projectNumber
      )
        throw new ServiceError(
          502,
          "github-graphql-invalid-response",
          "GitHub returned a different project",
          { upstream: "may-have-been-sent" },
        );
      const requested =
        kind === "projects-v2.fields"
          ? r.data?.owner?.projectV2?.fields
          : kind === "projects-v2.items"
            ? r.data?.owner?.projectV2?.items
            : kind === "discussions.categories"
              ? r.data?.repository?.discussionCategories
              : kind === "discussions.list"
                ? r.data?.repository?.discussions
                : kind === "discussions.get"
                  ? r.data?.repository?.discussion
                  : null;
      const usableRoot = isProject ? r.data?.owner?.projectV2 : r.data?.repository;
      if (!r.errors && usableRoot && kind !== "projects-v2.get" && requested === undefined)
        throw new ServiceError(
          502,
          "github-graphql-invalid-response",
          "GitHub omitted the requested report",
          { upstream: "may-have-been-sent" },
        );
      const collections = [
        r.data?.owner?.projectV2?.fields,
        r.data?.owner?.projectV2?.items,
        r.data?.repository?.discussionCategories,
        r.data?.repository?.discussions,
      ];
      if (v.first !== undefined && collections.some((c) => c && c.nodes.length > v.first!))
        throw new ServiceError(
          502,
          "github-graphql-page-bound",
          "GitHub exceeded the requested connection page",
          { upstream: "may-have-been-sent" },
        );
      const errors = (r.errors ?? []).map((e) => ({
        message: "GitHub GraphQL field failed",
        ...(e.type
          ? {
              type: (["FORBIDDEN", "NOT_FOUND", "RATE_LIMITED", "UNAUTHORIZED"].includes(e.type)
                ? e.type
                : "UNKNOWN") as
                | "FORBIDDEN"
                | "NOT_FOUND"
                | "RATE_LIMITED"
                | "UNAUTHORIZED"
                | "UNKNOWN",
            }
          : {}),
      }));
      const unavailable = isProject
        ? !r.data?.owner?.projectV2
        : !r.data?.repository || (kind === "discussions.get" && !r.data.repository.discussion);
      return {
        httpStatus: response.status,
        outcome: errors.length
          ? !unavailable
            ? ("partial" as const)
            : ("error" as const)
          : unavailable
            ? ("unavailable" as const)
            : ("success" as const),
        data: r.data ?? null,
        errors,
      };
    },
  });
}
export const githubGraphqlOperations = [
  operation("projects-v2.get"),
  operation("projects-v2.fields"),
  operation("projects-v2.items"),
  operation("discussions.categories"),
  operation("discussions.list"),
  operation("discussions.get"),
];
