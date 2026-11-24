import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const origin = z.string().regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
const id = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const options = z.strictObject({ apiOrigin: origin, accountId: id });
const discoveryOptions = z.strictObject({ apiOrigin: origin, environmentId: id });
const page = {
  limit: z.int().min(1).max(100).default(50),
  offset: z.int().nonnegative().default(0),
};
const status = z.object({ code: z.int().optional(), is_success: z.boolean() });
const pagination = z.object({ count: z.int().nonnegative(), total_count: z.int().nonnegative() });
const job = z.object({
  id,
  account_id: id.optional(),
  project_id: id.optional(),
  environment_id: id.optional(),
  name: z.string(),
  description: z.string().nullish(),
  state: z.int().optional(),
});
const run = z.object({
  id,
  account_id: id.optional(),
  project_id: id.optional(),
  environment_id: id.optional(),
  job_definition_id: id.optional(),
  status: z.int(),
  status_humanized: z.string().optional(),
  is_complete: z.boolean().optional(),
  is_success: z.boolean().optional(),
  is_error: z.boolean().optional(),
  is_cancelled: z.boolean().optional(),
  created_at: z.string().optional(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
  artifacts_saved: z.boolean().optional(),
});
const environment = z.object({
  id,
  account_id: id.optional(),
  project_id: id.optional(),
  name: z.string(),
  type: z.string().optional(),
  deployment_type: z.string().nullish(),
  dbt_version: z.string().nullish(),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "dbt returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  path(i: z.output<I>, o: z.output<W>): string;
  body?(i: z.output<I>, o: z.output<W>): unknown;
  project?(v: unknown, i: z.output<I>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    input: c.input,
    output: c.output,
    options: c.options,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
      "dbt-api-error",
    ],
    async run(context) {
      const body = c.body?.(context.input, context.options);
      const v = await readProviderJson(
        await context.upstream.request({
          host: (context.options as { apiOrigin: string }).apiOrigin,
          path: c.path(context.input, context.options),
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const reported = z.object({ status }).safeParse(v);
      if (reported.success && !reported.data.status.is_success)
        throw new ServiceError(502, "dbt-api-error", "dbt rejected the request", {
          upstream: "may-have-been-sent",
        });
      const result = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (!result.success) throw invalid();
      return result.data as z.input<O>;
    },
  });
}
function envelope<S extends z.ZodType>(data: S, list = false) {
  return z.object({
    status,
    data,
    extra: list
      ? z.object({ pagination })
      : z.object({ pagination: pagination.optional() }).optional(),
  });
}
const base = (o: z.output<typeof options>, version = 2) =>
  `/api/v${version}/accounts/${o.accountId}`;
const listQuery = (i: { limit: number; offset: number }, filters: Record<string, string> = {}) =>
  new URLSearchParams({
    limit: String(i.limit),
    offset: String(i.offset),
    order_by: "id",
    ...filters,
  });
const node = z.object({
  uniqueId: z.string(),
  name: z.string(),
  resourceType: z.string().nullish(),
});
const applied = node.extend({
  description: z.string().nullish(),
  database: z.string().nullish(),
  schema: z.string().nullish(),
  alias: z.string().nullish(),
  materializedType: z.string().nullish(),
  executionInfo: z
    .object({
      lastRunId: id.nullish(),
      lastRunStatus: z.string().nullish(),
      executeCompletedAt: z.string().nullish(),
      lastSuccessRunId: id.nullish(),
    })
    .nullish(),
  parents: z.array(node).nullish(),
});
const connection = z
  .object({
    edges: z.array(z.object({ node: applied })),
    pageInfo: z.object({
      hasNextPage: z.boolean(),
      endCursor: z.string().nullish(),
      startCursor: z.string().nullish(),
    }),
    totalCount: z.int().nonnegative().optional(),
  })
  .refine((v) => !v.pageInfo.hasNextPage || !!v.pageInfo.endCursor);
const graphError = z.object({
  path: z.array(z.union([z.string(), z.int()])).optional(),
  extensions: z.object({ code: z.string().optional() }).optional(),
});
const graphWire = z
  .object({
    data: z
      .object({
        environment: z.object({ applied: z.object({ models: connection }).nullish() }).nullish(),
      })
      .nullish(),
    errors: z.array(graphError).optional(),
  })
  .refine((v) => v.data !== undefined || !!v.errors?.length);
const graphOutput = z.strictObject({
  outcome: z.enum(["success", "partial", "error", "unavailable"]),
  data: graphWire.shape.data,
  errors: z.array(graphError),
});
export const dbtcloudProvider: ProviderPackage = {
  id: "dbt-cloud",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "dbt-cloud.jobs.list",
      description: "Read one account job page without commands or credentials.",
      options,
      input: z.strictObject({ ...page, projectId: id.optional(), environmentId: id.optional() }),
      output: envelope(z.array(job), true),
      example: { limit: 50 },
      path: (i, o) =>
        `${base(o)}/jobs/?${listQuery(i, { ...(i.projectId === undefined ? {} : { project_id: String(i.projectId) }), ...(i.environmentId === undefined ? {} : { environment_id: String(i.environmentId) }) })}`,
    }),
    operation({
      name: "dbt-cloud.jobs.get",
      description: "Get reporting metadata for one job; never trigger it.",
      options,
      input: z.strictObject({ jobId: id }),
      output: envelope(job),
      example: { jobId: 42 },
      path: (i, o) => `${base(o)}/jobs/${i.jobId}/`,
    }),
    operation({
      name: "dbt-cloud.runs.list",
      description: "Read one filtered account run page.",
      options,
      input: z.strictObject({
        ...page,
        jobId: id.optional(),
        projectId: id.optional(),
        environmentId: id.optional(),
      }),
      output: envelope(z.array(run), true),
      example: { jobId: 42 },
      path: (i, o) =>
        `${base(o)}/runs/?${listQuery(i, { ...(i.jobId === undefined ? {} : { job_definition_id: String(i.jobId) }), ...(i.projectId === undefined ? {} : { project_id: String(i.projectId) }), ...(i.environmentId === undefined ? {} : { environment_id: String(i.environmentId) }) })}`,
    }),
    operation({
      name: "dbt-cloud.runs.get",
      description: "Read run state once; caller controls polling and stopping.",
      options,
      input: z.strictObject({ runId: id }),
      output: envelope(run),
      example: { runId: 123 },
      path: (i, o) => `${base(o)}/runs/${i.runId}/`,
    }),
    operation({
      name: "dbt-cloud.environments.list",
      description: "Read one project's environment metadata through Admin API v3.",
      options,
      input: z.strictObject({ ...page, projectId: id }),
      output: envelope(z.array(environment), true),
      example: { projectId: 12 },
      path: (i, o) => `${base(o, 3)}/projects/${i.projectId}/environments/?${listQuery(i)}`,
    }),
    operation({
      name: "dbt-cloud.artifacts.list",
      description: "List available artifact filenames for a run; do not follow their paths.",
      options,
      input: z.strictObject({ runId: id }),
      output: envelope(z.array(z.string())),
      example: { runId: 123 },
      path: (i, o) => `${base(o)}/runs/${i.runId}/artifacts/`,
    }),
    operation({
      name: "dbt-cloud.manifest.nodes",
      description:
        "Download a bounded manifest and project one deterministic local node page without executable SQL.",
      options,
      input: z.strictObject({ runId: id, step: z.int().nonnegative().optional(), ...page }),
      output: z.strictObject({
        metadata: z.object({
          dbt_schema_version: z.string().optional(),
          dbt_version: z.string().optional(),
          generated_at: z.string().optional(),
          invocation_id: z.string().optional(),
        }),
        totalNodes: z.int(),
        offset: z.int(),
        nextOffset: z.int().nullable(),
        nodes: z.array(
          z.object({
            uniqueId: z.string(),
            name: z.string(),
            resourceType: z.string(),
            description: z.string().optional(),
            dependencies: z.array(z.string()),
          }),
        ),
      }),
      example: { runId: 123, limit: 50 },
      path: (i, o) =>
        `${base(o)}/runs/${i.runId}/artifacts/manifest.json${i.step === undefined ? "" : `?step=${i.step}`}`,
      project: (v, i) => {
        const parsed = z
          .object({
            metadata: z.object({
              dbt_schema_version: z.string().optional(),
              dbt_version: z.string().optional(),
              generated_at: z.string().optional(),
              invocation_id: z.string().optional(),
            }),
            nodes: z.record(
              z.string(),
              z.object({
                name: z.string(),
                resource_type: z.string(),
                description: z.string().optional(),
                depends_on: z.object({ nodes: z.array(z.string()) }).optional(),
              }),
            ),
          })
          .safeParse(v);
        if (!parsed.success) throw invalid();
        const keys = Object.keys(parsed.data.nodes).sort();
        return {
          metadata: parsed.data.metadata,
          totalNodes: keys.length,
          offset: i.offset,
          nextOffset: i.offset + i.limit < keys.length ? i.offset + i.limit : null,
          nodes: keys.slice(i.offset, i.offset + i.limit).map((key) => {
            const n = parsed.data.nodes[key]!;
            return {
              uniqueId: key,
              name: n.name,
              resourceType: n.resource_type,
              ...(n.description === undefined ? {} : { description: n.description }),
              dependencies: n.depends_on?.nodes ?? [],
            };
          }),
        };
      },
    }),
    operation({
      name: "dbt-cloud.discovery.models",
      description: "Read one environment applied-model page with health and direct parent lineage.",
      options: discoveryOptions,
      input: z.strictObject({
        first: z.int().min(1).max(500).default(100),
        after: z.string().min(1).max(8192).optional(),
      }),
      output: graphOutput,
      example: { first: 100 },
      path: () => "/graphql",
      body: (i, o) => ({
        query:
          "query TdasAppliedModels($environmentId: BigInt!, $first: Int!, $after: String) { environment(id: $environmentId) { applied { models(first: $first, after: $after) { edges { node { uniqueId name resourceType description database schema alias materializedType executionInfo { lastRunId lastRunStatus executeCompletedAt lastSuccessRunId } parents { uniqueId name resourceType } } } pageInfo { startCursor endCursor hasNextPage } totalCount } } } }",
        variables: { environmentId: o.environmentId, first: i.first, after: i.after ?? null },
      }),
      project: (v) => {
        const p = graphWire.safeParse(v);
        if (!p.success) throw invalid();
        const errors = p.data.errors ?? [];
        const available = !!p.data.data?.environment?.applied?.models;
        return {
          outcome: errors.length
            ? available
              ? "partial"
              : "error"
            : available
              ? "success"
              : "unavailable",
          data: p.data.data ?? null,
          errors,
        };
      },
    }),
  ],
};
