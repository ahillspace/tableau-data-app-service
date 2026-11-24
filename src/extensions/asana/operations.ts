import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const asanaSchemaSource =
  "https://github.com/Asana/openapi/blob/466e40b476c01ed5e50543a5616bc83d136aba14/defs/asana_oas.yaml";
const host = "https://app.asana.com/api/1.0";
const gid = z.string().regex(/^[A-Za-z0-9_-]+$/);
const empty = z.strictObject({});
const page = { limit: z.number().int().min(1).max(100).default(25), offset: z.string().optional() };
const compact = z.object({
  gid: z.string().min(1),
  resource_type: z.string().optional(),
  name: z.string().nullable().optional(),
});
const user = compact.extend({ resource_type: z.literal("user"), email: z.string().optional() });
const workspace = compact.extend({
  resource_type: z.literal("workspace"),
  is_organization: z.boolean().optional(),
});
const enumOption = z.object({
  gid: z.string().min(1),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
});
const customValue = z.object({
  gid: z.string().min(1),
  resource_type: z.literal("custom_field").optional(),
  name: z.string().optional(),
  resource_subtype: z.string().optional(),
  display_value: z.string().nullable().optional(),
  text_value: z.string().nullable().optional(),
  number_value: z.number().nullable().optional(),
  enum_value: enumOption.nullable().optional(),
  multi_enum_values: z.array(enumOption).optional(),
  date_value: z
    .object({ date: z.string().nullable().optional(), date_time: z.string().nullable().optional() })
    .nullable()
    .optional(),
});
const customField = customValue.extend({
  resource_type: z.literal("custom_field"),
  description: z.string().optional(),
  enum_options: z.array(enumOption).optional(),
  precision: z.number().int().optional(),
});
const task = compact.extend({
  resource_type: z.literal("task"),
  completed: z.boolean().optional(),
  completed_at: z.string().nullable().optional(),
  created_at: z.string().optional(),
  modified_at: z.string().optional(),
  due_on: z.string().nullable().optional(),
  due_at: z.string().nullable().optional(),
  assignee: compact.nullable().optional(),
  projects: z.array(compact).optional(),
  custom_fields: z.array(customValue).optional(),
  permalink_url: z.string().optional(),
  notes: z.string().optional(),
});
const project = compact.extend({
  resource_type: z.literal("project"),
  archived: z.boolean().optional(),
  completed: z.boolean().optional(),
  created_at: z.string().optional(),
  modified_at: z.string().optional(),
  due_on: z.string().nullable().optional(),
  start_on: z.string().nullable().optional(),
  owner: compact.nullable().optional(),
  workspace: compact.optional(),
  custom_fields: z.array(customValue).optional(),
  permalink_url: z.string().optional(),
});
const portfolio = compact.extend({
  resource_type: z.literal("portfolio"),
  archived: z.boolean().optional(),
  created_at: z.string().optional(),
  due_on: z.string().nullable().optional(),
  start_on: z.string().nullable().optional(),
  owner: compact.optional(),
  workspace: compact.optional(),
  custom_fields: z.array(customValue).optional(),
  permalink_url: z.string().optional(),
});
const portfolioItem = compact.extend({ resource_type: z.enum(["project", "portfolio"]) });
const setting = z.object({
  gid: z.string().optional(),
  resource_type: z.literal("custom_field_setting"),
  custom_field: customField.optional(),
  is_important: z.boolean().optional(),
});
const story = z.object({
  gid: z.string().min(1),
  resource_type: z.literal("story"),
  resource_subtype: z.string().optional(),
  text: z.string().optional(),
  created_at: z.string().optional(),
  created_by: compact.nullable().optional(),
});
const customFields =
  "custom_fields.gid,custom_fields.name,custom_fields.display_value,custom_fields.text_value,custom_fields.number_value,custom_fields.enum_value.gid,custom_fields.enum_value.name,custom_fields.multi_enum_values.gid,custom_fields.multi_enum_values.name,custom_fields.date_value.date,custom_fields.date_value.date_time";
const taskFields = `gid,resource_type,name,completed,completed_at,created_at,modified_at,due_on,due_at,assignee.gid,assignee.name,projects.gid,projects.name,${customFields},permalink_url`;
const projectFields = `gid,resource_type,name,archived,completed,created_at,modified_at,due_on,start_on,owner.gid,owner.name,workspace.gid,workspace.name,${customFields},permalink_url`;
const portfolioFields = `gid,resource_type,name,archived,created_at,due_on,start_on,owner.gid,owner.name,workspace.gid,workspace.name,${customFields},permalink_url`;
const storyFields =
  "gid,resource_type,resource_subtype,text,created_at,created_by.gid,created_by.name";
const customFieldFields =
  "gid,resource_type,name,resource_subtype,description,enum_options.gid,enum_options.name,enum_options.enabled,precision";
const nextPage = z.object({ offset: z.string() }).nullable().optional();
type Request = {
  path: string;
  query?: Record<string, unknown> | undefined;
  data?: unknown;
  method?: "POST" | "PUT";
  knownGid?: string | undefined;
};

function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  data: O,
  fields: string,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
  paginated = false,
) {
  const success = z.object({
    outcome: z.literal("success"),
    httpStatus: z.number().int(),
    data,
    next_page: nextPage,
  });
  const unknown = z.object({
    outcome: z.literal("unknown"),
    httpStatus: z.number().int().optional(),
    gid: z.string().optional(),
    message: z.string(),
  });
  return defineOperation({
    name: `asana.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [host], connection: true },
    options: empty,
    input,
    output: z.union([success, unknown]),
    example,
    errors: [
      "asana-http-error",
      "asana-rate-limited",
      "asana-invalid-response",
      "asana-response-too-large",
      "asana-request-too-large",
    ],
    async run({ upstream, input }) {
      const req = request(input);
      const parameters = new URLSearchParams({ opt_fields: fields });
      for (const [key, value] of Object.entries(req.query ?? {}))
        if (value !== undefined) parameters.set(key, String(value));
      const body = req.data === undefined ? undefined : JSON.stringify({ data: req.data });
      if (body && Buffer.byteLength(body) > 500000)
        throw new ServiceError(
          400,
          "asana-request-too-large",
          "Asana named write exceeds 500000 bytes",
          { upstream: "not-sent" },
        );
      let response;
      try {
        response = await upstream.request({
          host,
          path: `${req.path}?${parameters}`,
          method: req.method ?? "GET",
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body }),
        });
      } catch (error) {
        if (!req.method || (error instanceof ServiceError && error.upstream === "not-sent"))
          throw error;
        return {
          outcome: "unknown" as const,
          ...(req.knownGid ? { gid: req.knownGid } : {}),
          message: "Asana write outcome is unknown; no retry was attempted",
        };
      }
      let native: unknown;
      try {
        native = await readProviderJson(response, "Asana");
      } catch (error) {
        if (!req.method || response.status < 200 || response.status >= 300) throw error;
        return {
          outcome: "unknown" as const,
          httpStatus: response.status,
          ...(req.knownGid ? { gid: req.knownGid } : {}),
          message: "Asana successful write response could not be verified",
        };
      }
      const raw = native && typeof native === "object" ? (native as Record<string, unknown>) : {};
      const result = success.safeParse({
        outcome: "success",
        httpStatus: response.status,
        data: raw.data,
        ...(paginated ? { next_page: raw.next_page } : {}),
      });
      const returnedId = z.object({ gid: z.string().min(1) }).safeParse(raw.data);
      if (req.knownGid && returnedId.success && req.knownGid !== returnedId.data.gid)
        return {
          outcome: "unknown" as const,
          httpStatus: response.status,
          gid: req.knownGid,
          message: "Asana returned a different task identity",
        };
      if (result.success) return result.data as z.input<typeof success>;
      const identity = z.object({ gid: z.string().min(1) }).safeParse(raw.data);
      return {
        outcome: "unknown" as const,
        httpStatus: response.status,
        ...(identity.success
          ? { gid: identity.data.gid }
          : req.knownGid
            ? { gid: req.knownGid }
            : {}),
        message: "Asana response could not be verified",
      };
    },
  });
}
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const changes = {
  name: z.string().min(1).max(10000).optional(),
  notes: z.string().max(100000).optional(),
  completed: z.boolean().optional(),
  assignee: gid.nullable().optional(),
  due_on: date.nullable().optional(),
  due_at: z.iso.datetime({ offset: true }).nullable().optional(),
  custom_fields: z
    .record(gid, z.union([z.string(), z.number().finite(), z.array(gid), z.null()]))
    .optional(),
};
const exampleGid = "1234567890123456";
const customSettingFields =
  "gid,resource_type,is_important,custom_field.gid,custom_field.resource_type,custom_field.name,custom_field.resource_subtype,custom_field.description,custom_field.enum_options.gid,custom_field.enum_options.name,custom_field.enum_options.enabled,custom_field.precision";
export const asanaProvider: ProviderPackage = {
  id: "asana",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "viewer",
      empty,
      user,
      "gid,resource_type,name,email",
      () => ({ path: "/users/me" }),
      {},
      "Read the connected Asana viewer. Requires users:read for OAuth.",
    ),
    operation(
      "workspaces.list",
      z.strictObject(page),
      z.array(workspace),
      "gid,resource_type,name,is_organization",
      (query) => ({ path: "/workspaces", query }),
      { limit: 25 },
      "Read one workspace page. Requires workspaces:read.",
      true,
    ),
    operation(
      "projects.list",
      z.strictObject({ workspace_gid: gid, ...page, archived: z.boolean().optional() }),
      z.array(project),
      projectFields,
      ({ workspace_gid, ...query }) => ({ path: `/workspaces/${workspace_gid}/projects`, query }),
      { workspace_gid: exampleGid, limit: 25 },
      "Read one workspace project page. Requires projects:read.",
      true,
    ),
    operation(
      "projects.get",
      z.strictObject({ project_gid: gid }),
      project,
      projectFields,
      ({ project_gid }) => ({ path: `/projects/${project_gid}` }),
      { project_gid: exampleGid },
      "Read selected project reporting fields by persistent GID. Requires projects:read.",
    ),
    operation(
      "portfolios.list",
      z.strictObject({ workspace_gid: gid, ...page }),
      z.array(portfolio),
      portfolioFields,
      ({ workspace_gid, ...query }) => ({
        path: "/portfolios",
        query: { workspace: workspace_gid, owner: "me", ...query },
      }),
      { workspace_gid: exampleGid, limit: 25 },
      "Read one page of portfolios owned by the connected user in a workspace. Requires portfolios:read and applicable product access.",
      true,
    ),
    operation(
      "portfolios.get",
      z.strictObject({ portfolio_gid: gid }),
      portfolio,
      portfolioFields,
      ({ portfolio_gid }) => ({ path: `/portfolios/${portfolio_gid}` }),
      { portfolio_gid: exampleGid },
      "Read selected portfolio reporting fields. Requires portfolios:read.",
    ),
    operation(
      "portfolios.items.list",
      z.strictObject({ portfolio_gid: gid, ...page }),
      z.array(portfolioItem),
      "gid,resource_type,name",
      ({ portfolio_gid, ...query }) => ({ path: `/portfolios/${portfolio_gid}/items`, query }),
      { portfolio_gid: exampleGid, limit: 25 },
      "Read project/portfolio item identities from one portfolio page; inspect each resource_type. Requires portfolios:read.",
      true,
    ),
    operation(
      "tasks.list",
      z.strictObject({ project_gid: gid, ...page, completed_since: z.string().optional() }),
      z.array(task),
      taskFields,
      ({ project_gid, ...query }) => ({ path: `/projects/${project_gid}/tasks`, query }),
      { project_gid: exampleGid, limit: 25 },
      "Read one project task page, including selected custom field values. Requires tasks:read.",
      true,
    ),
    operation(
      "tasks.get",
      z.strictObject({ task_gid: gid }),
      task,
      `${taskFields},notes`,
      ({ task_gid }) => ({ path: `/tasks/${task_gid}` }),
      { task_gid: exampleGid },
      "Read one task and plain-text notes. Requires tasks:read.",
    ),
    operation(
      "custom-fields.get",
      z.strictObject({ custom_field_gid: gid }),
      customField,
      customFieldFields,
      ({ custom_field_gid }) => ({ path: `/custom_fields/${custom_field_gid}` }),
      { custom_field_gid: exampleGid },
      "Read typed custom-field definition metadata and enum-option GIDs. Requires custom_fields:read.",
    ),
    operation(
      "projects.custom-fields.list",
      z.strictObject({ project_gid: gid, ...page }),
      z.array(setting),
      customSettingFields,
      ({ project_gid, ...query }) => ({
        path: `/projects/${project_gid}/custom_field_settings`,
        query,
      }),
      { project_gid: exampleGid, limit: 25 },
      "Read one page of a project's custom-field settings. Requires projects:read.",
      true,
    ),
    operation(
      "tasks.stories.list",
      z.strictObject({ task_gid: gid, ...page }),
      z.array(story),
      storyFields,
      ({ task_gid, ...query }) => ({ path: `/tasks/${task_gid}/stories`, query }),
      { task_gid: exampleGid, limit: 25 },
      "Read one task story page. Stories include system activity as well as comments; inspect resource_subtype. Requires stories:read.",
      true,
    ),
    operation(
      "tasks.create",
      z
        .strictObject({
          workspace_gid: gid,
          projects: z.array(gid).max(20).optional(),
          ...changes,
          name: z.string().min(1).max(10000),
        })
        .refine(
          (value) => !(value.due_on != null && value.due_at != null),
          "Use due_on or due_at, not both",
        ),
      task,
      taskFields,
      ({ workspace_gid, ...data }) => ({
        path: "/tasks",
        method: "POST",
        data: { workspace: workspace_gid, ...data },
      }),
      { workspace_gid: exampleGid, name: "Example task" },
      "Explicitly create one task in the given workspace; optional project GIDs must belong to it. Requires tasks:write; never retried.",
    ),
    operation(
      "tasks.update",
      z.strictObject({
        task_gid: gid,
        changes: z
          .strictObject(changes)
          .refine((value) => Object.keys(value).length > 0, "At least one change is required")
          .refine(
            (value) => !(value.due_on != null && value.due_at != null),
            "Use due_on or due_at, not both",
          ),
      }),
      task,
      taskFields,
      ({ task_gid, changes }) => ({
        path: `/tasks/${task_gid}`,
        method: "PUT",
        data: changes,
        knownGid: task_gid,
      }),
      { task_gid: exampleGid, changes: { completed: true } },
      "Explicitly update selected task fields by GID. Requires tasks:write; no project-membership mutation or retries.",
    ),
    operation(
      "tasks.comments.create",
      z.strictObject({ task_gid: gid, text: z.string().min(1).max(100000) }),
      story,
      storyFields,
      ({ task_gid, text }) => ({
        path: `/tasks/${task_gid}/stories`,
        method: "POST",
        data: { text },
      }),
      { task_gid: exampleGid, text: "Example comment" },
      "Create one plain-text task comment through the story endpoint. Requires stories:write; never retried.",
    ),
  ],
};
