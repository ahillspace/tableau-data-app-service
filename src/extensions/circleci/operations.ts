import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://circleci.com/api/v3";
const uuid = z.uuid();
const options = z.strictObject({ projectId: uuid });
const cursor = z.string().min(1).max(16384);
const paging = { limit: z.number().int().min(1).max(20).default(20), cursor: cursor.optional() };
const ref = z.object({ id: uuid });
const time = z.string().nullable().optional();
const project = z.object({
  id: uuid,
  attributes: z.object({ name: z.string(), is_followed: z.boolean().optional() }),
  references: z.object({ org: ref }),
});
const pipeline = z.object({
  id: uuid,
  attributes: z.object({
    name: z.string(),
    created_at: time,
    config: z.object({ file_path: z.string(), file_type: z.string(), type: z.string() }).optional(),
    checkout: z.object({ type: z.string() }).optional(),
  }),
  references: z.object({ project: ref }),
});
const counts = z.object({
  total_count: z.number().int(),
  is_truncated: z.boolean(),
  count_by_outcome: z.record(z.string(), z.number().int()),
  count_by_phase: z.record(z.string(), z.number().int()),
});
const run = z.object({
  id: uuid,
  attributes: z.object({
    number: z.number().int(),
    created_at: z.string(),
    phase: z.string(),
    current_outcome: z.string().nullable().optional(),
    workflows: counts.nullable().optional(),
  }),
  references: z.object({
    project: ref,
    pipeline: ref,
    event: z
      .object({
        attributes: z.object({
          type: z.string().nullable().optional(),
          action: z.string().nullable().optional(),
          vcs: z
            .object({
              branch: z.string().nullable().optional(),
              revision: z.string().nullable().optional(),
              tag: z.string().nullable().optional(),
            })
            .nullable()
            .optional(),
        }),
      })
      .optional(),
  }),
});
const workflow = z.object({
  id: uuid,
  attributes: z.object({
    name: z.string(),
    phase: z.string(),
    outcome: z.string().nullable().optional(),
    current_outcome: z.string().nullable().optional(),
    created_at: time,
    ended_at: time,
    tag: z.string().nullable().optional(),
    auto_rerun: z
      .object({ max_reruns: z.number().int(), number: z.number().int() })
      .nullable()
      .optional(),
  }),
  references: z.object({ project: ref, run: ref }),
});
const job = z.object({
  id: uuid,
  attributes: z.object({
    name: z.string(),
    type: z.string(),
    phase: z.string(),
    number: z.number().int().optional(),
    outcome: z.string().nullable().optional(),
    created_at: time,
    started_at: time,
    ended_at: time,
    queued_at: time,
    executor: z.string().nullable().optional(),
  }),
  references: z.object({
    project: ref,
    workflow: ref,
    pipeline: ref.optional(),
    run: ref.optional(),
  }),
});
const artifact = z.object({
  attributes: z.object({ execution: z.number().int(), path: z.string() }),
});
function invalid() {
  return new ServiceError(
    502,
    "circleci-invalid-response",
    "CircleCI returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
function scopeMismatch() {
  return new ServiceError(
    403,
    "circleci-project-mismatch",
    "CircleCI resource does not belong to the configured project",
    { upstream: "may-have-been-sent" },
  );
}
async function read(context: ProviderContext, path: string) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
    "CircleCI",
  );
}
function checkProject(value: unknown, projectId: string) {
  const p = z.object({ references: z.object({ project: ref }) }).safeParse(value);
  if (!p.success) throw invalid();
  if (p.data.references.project.id !== projectId) throw scopeMismatch();
}
async function verifyParent(
  context: ProviderContext,
  kind: "runs" | "workflows" | "jobs",
  id: string,
  projectId: string,
) {
  const envelope = z.object({ data: z.unknown() }).safeParse(await read(context, `/${kind}/${id}`));
  if (!envelope.success) throw invalid();
  checkProject(envelope.data.data, projectId);
}
function operation<I extends z.ZodType, R extends z.ZodType>(config: {
  name: string;
  input: I;
  row: R;
  path: (i: z.output<I>, o: z.output<typeof options>) => string;
  example: z.JSONType;
  list?: boolean;
  paged?: boolean;
  projectScoped?: boolean;
  parent?: (i: z.output<I>) => { kind: "runs" | "workflows" | "jobs"; id: string };
}) {
  const output = config.list
    ? z.object({ data: z.array(config.row), nextCursor: cursor.nullable() })
    : z.object({ data: config.row });
  return defineOperation({
    name: `circleci.${config.name}`,
    contractMajor: 1,
    description: `Read CircleCI ${config.name} within one configured project`,
    requirements: {
      apiHosts: [host],
      authentication: ["static"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    options,
    input: config.input,
    output,
    example: config.example,
    errors: [
      "circleci-http-error",
      "circleci-rate-limited",
      "circleci-invalid-response",
      "circleci-response-too-large",
      "circleci-project-mismatch",
    ],
    async run(context) {
      const parent = config.parent?.(context.input);
      if (parent) await verifyParent(context, parent.kind, parent.id, context.options.projectId);
      const body = await read(context, config.path(context.input, context.options));
      if (config.list) {
        const schema = z.object({
          data: z.array(config.row),
          page: config.paged ? z.object({ next: cursor.nullable() }) : z.undefined().optional(),
        });
        const parsed = schema.safeParse(body);
        if (!parsed.success) throw invalid();
        if (config.projectScoped)
          for (const row of parsed.data.data) checkProject(row, context.options.projectId);
        const next = parsed.data.page?.next ?? null;
        if (next === (context.input as { cursor?: string }).cursor) throw invalid();
        return { data: parsed.data.data as z.input<R>[], nextCursor: next };
      }
      const parsed = z.object({ data: config.row }).safeParse(body);
      if (!parsed.success) throw invalid();
      const result = (parsed.data as { data: z.output<R> }).data;
      if (config.projectScoped) checkProject(result, context.options.projectId);
      if (config.name === "project.get" && project.parse(result).id !== context.options.projectId)
        throw scopeMismatch();
      return { data: result as z.input<R> };
    },
  });
}
const pageQuery = (i: { limit: number; cursor?: string | undefined }) =>
  new URLSearchParams({
    "page[limit]": String(i.limit),
    ...(i.cursor ? { "page[cursor]": i.cursor } : {}),
  });
const empty = z.strictObject({});
const one = z.strictObject({ id: uuid });
const exampleId = "11111111-1111-4111-8111-111111111111";
export const circleciProvider: ProviderPackage = {
  id: "circleci",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "project.get",
      input: empty,
      row: project,
      path: (_i, o) => `/projects/${o.projectId}`,
      example: {},
    }),
    operation({
      name: "pipelines.list",
      input: empty,
      row: ref,
      path: (_i, o) => `/pipelines?${new URLSearchParams({ "filter[project_id]": o.projectId })}`,
      example: {},
      list: true,
    }),
    operation({
      name: "pipelines.get",
      input: one,
      row: pipeline,
      path: (i, o) =>
        `/pipelines/${i.id}?${new URLSearchParams({ "filter[project_id]": o.projectId })}`,
      example: { id: exampleId },
      projectScoped: true,
    }),
    operation({
      name: "runs.list",
      input: z.strictObject(paging),
      row: run,
      path: (i, o) => {
        const q = pageQuery(i);
        q.set("filter[project_id]", o.projectId);
        return `/runs?${q}`;
      },
      example: {},
      list: true,
      paged: true,
      projectScoped: true,
    }),
    operation({
      name: "runs.get",
      input: one,
      row: run,
      path: (i) => `/runs/${i.id}`,
      example: { id: exampleId },
      projectScoped: true,
    }),
    operation({
      name: "workflows.list",
      input: z.strictObject({ ...paging, runId: uuid }),
      row: workflow,
      path: (i) => {
        const q = pageQuery(i);
        q.set("filter[run_id]", i.runId);
        return `/workflows?${q}`;
      },
      example: { runId: exampleId },
      list: true,
      paged: true,
      projectScoped: true,
      parent: (i) => ({ kind: "runs", id: i.runId }),
    }),
    operation({
      name: "workflows.get",
      input: one,
      row: workflow,
      path: (i) => `/workflows/${i.id}`,
      example: { id: exampleId },
      projectScoped: true,
    }),
    operation({
      name: "jobs.list",
      input: z.strictObject({ workflowId: uuid }),
      row: job,
      path: (i) => `/jobs?${new URLSearchParams({ "filter[workflow_id]": i.workflowId })}`,
      example: { workflowId: exampleId },
      list: true,
      projectScoped: true,
      parent: (i) => ({ kind: "workflows", id: i.workflowId }),
    }),
    operation({
      name: "jobs.get",
      input: one,
      row: job,
      path: (i) => `/jobs/${i.id}`,
      example: { id: exampleId },
      projectScoped: true,
    }),
    operation({
      name: "jobs.artifacts",
      input: z.strictObject({ jobId: uuid }),
      row: artifact,
      path: (i) => `/jobs/${i.jobId}/artifacts`,
      example: { jobId: exampleId },
      list: true,
      parent: (i) => ({ kind: "jobs", id: i.jobId }),
    }),
  ],
};
