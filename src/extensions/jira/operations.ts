import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";
import { jiraServiceManagementOperations } from "./jsm.ts";
import { jiraResourceOperations } from "./resources.ts";

const host = "https://api.atlassian.com";
const options = z.strictObject({ cloudId: z.uuid() });
const empty = z.strictObject({});
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/);
const fields = z.record(z.string(), z.json());
const issue = z
  .object({ id: z.string(), key: z.string().optional(), fields: fields.optional() })
  .catchall(z.json());
const project = z.object({ id: z.string(), key: z.string(), name: z.string() }).catchall(z.json());
const adf = z
  .object({ type: z.literal("doc"), version: z.literal(1), content: z.array(z.json()) })
  .catchall(z.json());
const sites = z.array(
  z
    .object({
      id: z.string(),
      url: z.string(),
      name: z.string(),
      scopes: z.array(z.string()),
    })
    .catchall(z.json()),
);
const pageInput = {
  startAt: z.int().nonnegative().optional(),
  maxResults: z.int().min(1).max(100).optional(),
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];

async function request(context: ProviderContext, cloudId: string, path: string, body?: unknown) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path: `/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3${path}`,
      method: body === undefined ? "GET" : "POST",
      headers: [
        ["accept", "application/json"],
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
function query(parameters: Record<string, unknown>) {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters))
    if (value !== undefined)
      result.set(key, Array.isArray(value) ? value.join(",") : String(value));
  return result.size ? `?${result}` : "";
}
function parseResult<O extends z.ZodType>(schema: O, value: unknown): z.input<O> {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ServiceError(
      502,
      "provider-invalid-response",
      "Jira returned an unexpected response envelope",
      {
        upstream: "may-have-been-sent",
      },
    );
  return value as z.input<O>;
}

function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  run(context: ProviderContext, input: z.output<I>, cloudId: string): Promise<unknown>;
}) {
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: {
      apiHosts: [host],
      authentication: ["static", "authorization_code"],
      connection: true,
    },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const value = await config.run(context, context.input, context.options.cloudId);
      return parseResult(config.output, value);
    },
  });
}

export const jiraProvider: ProviderPackage = {
  id: "jira",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    ...jiraResourceOperations,
    ...jiraServiceManagementOperations,
    defineOperation({
      name: "jira.sites.list",
      contractMajor: 1,
      description:
        "List Atlassian sites available to the connected OAuth user, including cloud IDs and site-specific scopes.",
      requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
      input: empty,
      options: empty,
      example: {},
      errors,
      output: sites,
      async run({ upstream }) {
        return parseResult(
          sites,
          await readProviderJson(
            await upstream.request({
              host,
              method: "GET",
              path: "/oauth/token/accessible-resources",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
      },
    }),
    operation({
      name: "jira.projects.list",
      description: "List one page of visible Jira Cloud projects",
      input: z.strictObject({ ...pageInput, query: z.string().max(1024).optional() }),
      output: z
        .object({
          values: z.array(project),
          startAt: z.number(),
          maxResults: z.number(),
          isLast: z.boolean(),
        })
        .catchall(z.json()),
      example: { maxResults: 25 },
      run: (context, input, cloudId) => request(context, cloudId, `/project/search${query(input)}`),
    }),
    operation({
      name: "jira.fields.list",
      description:
        "Read the visible Jira field catalog; this is not project create-field validation",
      input: empty,
      output: z.array(z.object({ id: z.string(), name: z.string() }).catchall(z.json())),
      example: {},
      run: (context, _input, cloudId) => request(context, cloudId, "/field"),
    }),
    operation({
      name: "jira.create.issue-types",
      description: "Read one page of create-eligible issue types for a project",
      input: z.strictObject({ projectIdOrKey: identifier, ...pageInput }),
      output: z
        .object({
          issueTypes: z.array(z.object({ id: z.string(), name: z.string() }).catchall(z.json())),
          startAt: z.number(),
          maxResults: z.number(),
          total: z.number(),
        })
        .catchall(z.json()),
      example: { projectIdOrKey: "DEMO" },
      run: (context, { projectIdOrKey, ...parameters }, cloudId) =>
        request(
          context,
          cloudId,
          `/issue/createmeta/${encodeURIComponent(projectIdOrKey)}/issuetypes${query(parameters)}`,
        ),
    }),
    operation({
      name: "jira.create.fields",
      description: "Read one page of required and allowed fields for a project and issue type",
      input: z.strictObject({ projectIdOrKey: identifier, issueTypeId: identifier, ...pageInput }),
      output: z
        .object({
          fields: z.array(
            z
              .object({ fieldId: z.string(), name: z.string(), required: z.boolean() })
              .catchall(z.json()),
          ),
          startAt: z.number(),
          maxResults: z.number(),
          total: z.number(),
        })
        .catchall(z.json()),
      example: { projectIdOrKey: "DEMO", issueTypeId: "10001" },
      run: (context, { projectIdOrKey, issueTypeId, ...parameters }, cloudId) =>
        request(
          context,
          cloudId,
          `/issue/createmeta/${encodeURIComponent(projectIdOrKey)}/issuetypes/${encodeURIComponent(issueTypeId)}${query(parameters)}`,
        ),
    }),
    operation({
      name: "jira.issues.search",
      description: "Search one page using enhanced JQL search and its opaque nextPageToken",
      input: z.strictObject({
        jql: z.string().min(1).max(65536),
        nextPageToken: z.string().max(16384).optional(),
        maxResults: z.int().min(1).max(100).optional(),
        fields: z.array(z.string().min(1).max(255)).max(100).optional(),
        fieldsByKeys: z.boolean().optional(),
        reconcileIssues: z.array(z.int().positive()).max(50).optional(),
      }),
      output: z
        .object({
          issues: z.array(issue),
          isLast: z.boolean(),
          nextPageToken: z.string().nullable().optional(),
        })
        .catchall(z.json()),
      example: {
        jql: "project = DEMO ORDER BY created DESC",
        maxResults: 25,
        fields: ["summary", "status"],
      },
      run: (context, input, cloudId) => request(context, cloudId, "/search/jql", input),
    }),
    operation({
      name: "jira.issues.get",
      description: "Read a Jira issue by its exact ID or key",
      input: z.strictObject({
        issueIdOrKey: identifier,
        fields: z.array(z.string().min(1).max(255)).max(100).optional(),
        expand: z.string().max(4096).optional(),
      }),
      output: issue,
      example: { issueIdOrKey: "DEMO-1" },
      run: (context, { issueIdOrKey, ...parameters }, cloudId) =>
        request(context, cloudId, `/issue/${encodeURIComponent(issueIdOrKey)}${query(parameters)}`),
    }),
    operation({
      name: "jira.issues.create",
      description:
        "Create one issue with project-specific fields; Jira validates required fields and permissions",
      input: z.strictObject({
        fields: z
          .object({
            project: z.union([
              z.strictObject({ id: identifier }),
              z.strictObject({ key: identifier }),
            ]),
            issuetype: z.strictObject({ id: identifier }),
            summary: z.string().min(1).max(255),
            description: adf.optional(),
          })
          .catchall(z.json()),
      }),
      output: z.object({ id: z.string(), key: z.string(), self: z.string() }).catchall(z.json()),
      example: {
        fields: {
          project: { key: "DEMO" },
          issuetype: { id: "10001" },
          summary: "Review the report",
        },
      },
      run: (context, input, cloudId) => request(context, cloudId, "/issue", input),
    }),
    operation({
      name: "jira.comments.add",
      description: "Add one ADF comment to an existing Jira issue",
      input: z.strictObject({ issueIdOrKey: identifier, body: adf }),
      output: z.object({ id: z.string() }).catchall(z.json()),
      example: {
        issueIdOrKey: "DEMO-1",
        body: {
          type: "doc",
          version: 1,
          content: [{ type: "paragraph", content: [{ type: "text", text: "Report reviewed." }] }],
        },
      },
      run: (context, { issueIdOrKey, ...body }, cloudId) =>
        request(context, cloudId, `/issue/${encodeURIComponent(issueIdOrKey)}/comment`, body),
    }),
  ],
};
