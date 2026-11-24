import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const organization = z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/);
const org = z.strictObject({ organization });
const project = z.strictObject({ organization, projectId: z.uuid() });
const id = z.int().positive();
const empty = z.strictObject({});
const page = {
  top: z.int().min(1).max(200).default(50),
  continuationToken: z.string().min(1).max(16384).optional(),
};
const errors = [
  "invalid-input",
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
const projectInfo = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().optional(),
  state: z.string().optional(),
  visibility: z.string().optional(),
  revision: z.number().optional(),
});
const build = z.object({
  id,
  buildNumber: z.string().optional(),
  status: z.string().optional(),
  result: z.string().optional(),
  queueTime: z.string().optional(),
  startTime: z.string().nullish(),
  finishTime: z.string().nullish(),
  definition: z.object({ id, name: z.string().optional() }).optional(),
  project: z.object({ id: z.string(), name: z.string().optional() }).optional(),
  sourceBranch: z.string().optional(),
  sourceVersion: z.string().optional(),
});
const pipeline = z.object({
  id,
  name: z.string(),
  folder: z.string().optional(),
  revision: z.int().optional(),
});
const release = z.object({
  id,
  name: z.string(),
  status: z.string().optional(),
  createdOn: z.string().optional(),
  modifiedOn: z.string().optional(),
  releaseDefinition: z.object({ id, name: z.string().optional() }).optional(),
});
const fields = z
  .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,199}$/))
  .min(1)
  .max(100)
  .default(["System.Id", "System.Title", "System.WorkItemType", "System.State"]);
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Azure DevOps returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
const list = <T extends z.ZodType>(item: T) =>
  z.object({
    count: z.int().nonnegative(),
    value: z.array(item),
    continuationToken: z.string().nullable(),
  });
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  options: W;
  output: O;
  example: z.JSONType;
  service?: "releases" | "analytics";
  path(i: z.output<I>, o: z.output<W>): string;
  body?(i: z.output<I>, o: z.output<W>): unknown;
  list?: boolean;
  project?(v: unknown, i: z.output<I>): unknown;
  validate?(v: z.output<O>, i: z.output<I>): boolean;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static", "authorization_code"], connection: true },
    options: c.options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors,
    async run(context) {
      const o = context.options as { organization: string };
      const host = `https://${c.service === "releases" ? "vsrm.dev.azure.com" : c.service === "analytics" ? "analytics.dev.azure.com" : "dev.azure.com"}/${o.organization}`;
      const body = c.body?.(context.input, context.options);
      const response = await context.upstream.request({
        host,
        path: c.path(context.input, context.options),
        method: body === undefined ? "GET" : "POST",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let v = await readProviderJson(response);
      if (c.list) {
        const p = z
          .object({ count: z.int().nonnegative(), value: z.array(z.unknown()) })
          .safeParse(v);
        if (!p.success) throw invalid();
        const values = response.headers
          .filter(([k]) => k.toLowerCase() === "x-ms-continuationtoken")
          .map(([, v]) => v);
        if (values.length > 1 || values.some((v) => !v || v.length > 16384 || /[\r\n\0]/.test(v)))
          throw invalid();
        v = { ...p.data, continuationToken: values[0] ?? null };
      }
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (!p.success || (c.validate && !c.validate(p.data, context.input))) throw invalid();
      if (c.name === "azure-devops.analytics.work-items") {
        const next = (p.data as { "@odata.nextLink"?: string })["@odata.nextLink"];
        if (next) {
          try {
            analyticsPath(
              { ...(context.input as z.output<typeof analyticsInput>), cursor: next },
              context.options as z.output<typeof analyticsOptions>,
            );
          } catch {
            throw invalid();
          }
        }
      }
      return p.data as z.input<O>;
    },
  });
}
const paging = (
  i: { top: number; continuationToken?: string | undefined },
  more: Record<string, string> = {},
) =>
  new URLSearchParams({
    "api-version": "7.1",
    $top: String(i.top),
    ...(i.continuationToken === undefined ? {} : { continuationToken: i.continuationToken }),
    ...more,
  });
const projectPath = (o: z.output<typeof project>) => `/${o.projectId}/_apis`;
const analyticsOptions = z.strictObject({
  organization,
  projectName: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => v !== "." && v !== ".." && !/[\\/?#%\r\n\0]/.test(v)),
  filter: z.string().min(1).max(4000).optional(),
});
const analyticsFields = "WorkItemId,Title,WorkItemType,State,CreatedDate,ChangedDate";
const analyticsInput = z.strictObject({
  top: z.int().min(1).max(1000).default(1000),
  cursor: z.string().max(32768).optional(),
});
function analyticsPath(i: z.output<typeof analyticsInput>, o: z.output<typeof analyticsOptions>) {
  const path = `/${encodeURIComponent(o.projectName)}/_odata/v2.0/WorkItems`;
  const fixed = new URLSearchParams({
    $select: analyticsFields,
    $orderby: "WorkItemId asc",
    $top: String(i.top),
    ...(o.filter === undefined ? {} : { $filter: o.filter }),
  });
  if (!i.cursor) return `${path}?${fixed}`;
  let url: URL;
  try {
    url = new URL(i.cursor);
  } catch {
    throw badCursor();
  }
  if (
    url.origin !== "https://analytics.dev.azure.com" ||
    url.pathname !== `/${o.organization}${path}` ||
    url.username ||
    url.password ||
    url.hash
  )
    throw badCursor();
  for (const [key] of url.searchParams)
    if ((!fixed.has(key) && key !== "$skiptoken") || url.searchParams.getAll(key).length !== 1)
      throw badCursor();
  for (const [k, v] of fixed) if (url.searchParams.get(k) !== v) throw badCursor();
  if (!url.searchParams.get("$skiptoken")) throw badCursor();
  return path + url.search;
}
function badCursor() {
  return new ServiceError(
    400,
    "invalid-input",
    "Expected Analytics continuation for the same organization/project/version/resource and fixed query",
    { upstream: "not-sent" },
  );
}
export const azuredevopsProvider: ProviderPackage = {
  id: "azure-devops",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "azure-devops.projects.list",
      description:
        "List one accessible organization project page with continuation from response headers.",
      input: z.strictObject(page),
      options: org,
      output: list(projectInfo),
      example: { top: 50 },
      list: true,
      path: (i) => `/_apis/projects?${paging(i)}`,
    }),
    operation({
      name: "azure-devops.work-items.wiql",
      description:
        "Execute one flat WIQL read and return IDs/asOf only; no hidden field-fetch fanout.",
      input: z.strictObject({
        query: z.string().min(1).max(32000),
        top: z.int().min(1).max(200).default(200),
      }),
      options: project,
      output: z.object({
        queryType: z.literal("flat"),
        queryResultType: z.string().optional(),
        asOf: z.string(),
        workItems: z.array(z.object({ id })),
      }),
      example: {
        query:
          "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project ORDER BY [System.Id]",
      },
      path: (i, o) =>
        `${projectPath(o)}/wit/wiql?${new URLSearchParams({ "api-version": "7.1", $top: String(i.top) })}`,
      body: (i) => ({ query: i.query }),
    }),
    operation({
      name: "azure-devops.work-items.batch",
      description:
        "Fetch explicit work-item fields for up to 200 IDs at optional WIQL asOf, failing on missing items.",
      input: z.strictObject({
        ids: z
          .array(id)
          .min(1)
          .max(200)
          .refine((a) => new Set(a).size === a.length),
        fields,
        asOf: z.iso.datetime().optional(),
      }),
      options: project,
      output: z.object({
        count: z.int(),
        value: z.array(
          z.object({ id, rev: z.int().optional(), fields: z.record(z.string(), z.json()) }),
        ),
      }),
      example: { ids: [1, 2] },
      path: (_, o) => `${projectPath(o)}/wit/workitemsbatch?api-version=7.1`,
      body: (i) => ({
        ids: i.ids,
        fields: i.fields,
        errorPolicy: "Fail",
        ...(i.asOf === undefined ? {} : { asOf: i.asOf }),
      }),
      validate: (v, i) =>
        v.value.length === i.ids.length &&
        new Set(v.value.map((x) => x.id)).size === i.ids.length &&
        v.value.every((x) => i.ids.includes(x.id)),
    }),
    operation({
      name: "azure-devops.builds.list",
      description: "Read one build-status page, omitting logs, identities and artifact URLs.",
      input: z.strictObject({ ...page, definitionId: id.optional() }),
      options: project,
      output: list(build),
      example: { top: 50 },
      list: true,
      path: (i, o) =>
        `${projectPath(o)}/build/builds?${paging(i, { ...(i.definitionId === undefined ? {} : { definitions: String(i.definitionId) }), queryOrder: "finishTimeDescending" })}`,
    }),
    operation({
      name: "azure-devops.builds.get",
      description: "Read one build's status and confirmed identity without triggering it.",
      input: z.strictObject({ buildId: id }),
      options: project,
      output: build,
      example: { buildId: 1 },
      path: (i, o) => `${projectPath(o)}/build/builds/${i.buildId}?api-version=7.1`,
    }),
    operation({
      name: "azure-devops.pipelines.list",
      description: "List one pipeline identity page without YAML, secrets or run triggers.",
      input: z.strictObject(page),
      options: project,
      output: list(pipeline),
      example: { top: 50 },
      list: true,
      path: (i, o) => `${projectPath(o)}/pipelines?${paging(i, { orderBy: "name asc" })}`,
    }),
    operation({
      name: "azure-devops.releases.list",
      description:
        "Read classic Release metadata through the separately allowlisted vsrm organization base.",
      input: z.strictObject(page),
      options: project,
      output: list(release),
      example: { top: 50 },
      list: true,
      service: "releases",
      path: (i, o) => `${projectPath(o)}/release/releases?${paging(i)}`,
    }),
    operation({
      name: "azure-devops.analytics.work-items",
      description:
        "Read a bounded stable v2 Analytics WorkItems OData projection; a separate eventual-consistency reporting API.",
      input: analyticsInput,
      options: analyticsOptions,
      output: z.object({
        value: z.array(
          z.object({
            WorkItemId: id,
            Title: z.string().nullish(),
            WorkItemType: z.string().nullish(),
            State: z.string().nullish(),
            CreatedDate: z.string().nullish(),
            ChangedDate: z.string().nullish(),
          }),
        ),
        "@odata.nextLink": z.string().optional(),
      }),
      example: { top: 1000 },
      service: "analytics",
      path: analyticsPath,
    }),
  ],
};
