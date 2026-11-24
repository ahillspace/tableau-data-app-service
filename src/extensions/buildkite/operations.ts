import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.buildkite.com/v2";
const slug = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const options = z.strictObject({ organization: slug, pipeline: slug });
const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid();
const time = z.string().nullable().optional();
const paging = { page: number.default(1), per_page: z.number().int().min(1).max(100).default(30) };
const cursor = z.string().min(1).max(16384);
const pipeline = z.object({
  id: uuid,
  name: z.string(),
  slug: z.string(),
  default_branch: z.string().optional(),
  created_at: time,
  archived_at: time,
  visibility: z.string().optional(),
  scheduled_builds_count: z.number().int().optional(),
  running_builds_count: z.number().int().optional(),
  scheduled_jobs_count: z.number().int().optional(),
  running_jobs_count: z.number().int().optional(),
  waiting_jobs_count: z.number().int().optional(),
});
const build = z.object({
  id: uuid,
  number,
  state: z.string(),
  blocked: z.boolean().optional(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  source: z.string().optional(),
  created_at: time,
  scheduled_at: time,
  started_at: time,
  failing_at: time,
  finished_at: time,
  job_state_counts: z.record(z.string(), z.number().int()).optional(),
});
const job = z.object({
  id: uuid,
  type: z.string(),
  state: z.string(),
  name: z.string().nullable().optional(),
  step_key: z.string().nullable().optional(),
  soft_failed: z.boolean().optional(),
  exit_status: z.number().int().nullable().optional(),
  promised_exit_status: z.number().int().optional(),
  promised_exit_status_at: time,
  created_at: time,
  scheduled_at: time,
  runnable_at: time,
  started_at: time,
  finished_at: time,
  expired_at: time,
  concurrency_wait_time_ms: z.number().int().nullable().optional(),
  retried: z.boolean().optional(),
  retried_in_job_id: uuid.nullable().optional(),
  retries_count: z.number().int().nullable().optional(),
  parallel_group_index: z.number().int().nullable().optional(),
  parallel_group_total: z.number().int().nullable().optional(),
});
const artifact = z.object({
  id: uuid,
  job_id: uuid,
  state: z.string(),
  path: z.string(),
  filename: z.string().optional(),
  mime_type: z.string().nullable().optional(),
  file_size: z.number().int().nonnegative().optional(),
  sha1sum: z.string().nullable().optional(),
});
const jobStates = z.enum([
  "pending",
  "waiting",
  "waiting_failed",
  "blocked",
  "blocked_failed",
  "unblocked",
  "unblocked_failed",
  "scheduled",
  "assigned",
  "accepted",
  "running",
  "passed",
  "failed",
  "timed_out",
  "timing_out",
  "canceled",
  "canceling",
  "skipped",
  "broken",
  "expired",
  "limited",
]);
function invalid() {
  return new ServiceError(
    502,
    "buildkite-invalid-response",
    "Buildkite returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
function nextValue(
  raw: string | null,
  path: string,
  query: URLSearchParams,
  key: "page" | "after",
) {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== "https://api.buildkite.com" ||
    url.pathname !== `/v2${path}` ||
    url.username ||
    url.password ||
    url.hash
  )
    throw invalid();
  for (const name of new Set(url.searchParams.keys())) {
    if (name === key) {
      if (url.searchParams.getAll(name).length !== 1) throw invalid();
    } else {
      const actual = url.searchParams.getAll(name),
        expected = query.getAll(name);
      if (
        !expected.length ||
        actual.length !== expected.length ||
        actual.some((value, i) => value !== expected[i])
      )
        throw invalid();
    }
  }
  const value = url.searchParams.get(key);
  if (!value || value.length > 16384 || value === query.get(key)) throw invalid();
  if (
    key === "page" &&
    (!/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) !== Number(query.get("page") ?? 1) + 1)
  )
    throw invalid();
  return value;
}
function headerNext(headers: [string, string][]) {
  const raw = headers
    .filter(([key]) => key.toLowerCase() === "link")
    .map(([, v]) => v)
    .join(",");
  const links = [...raw.matchAll(/<([^>]+)>\s*;\s*rel="next"/g)];
  if (links.length > 1) throw invalid();
  return links[0]?.[1] ?? null;
}
function operation<I extends z.ZodType, R extends z.ZodType>(config: {
  name: string;
  input: I;
  row: R;
  path: (i: z.output<I>, o: z.output<typeof options>) => string;
  query: (i: z.output<I>) => URLSearchParams;
  example: z.JSONType;
  mode?: "offset" | "cursor";
}) {
  const output = config.mode
    ? z.object({
        items: z.array(config.row),
        pagination: z.object({ nextPage: number.nullable(), nextCursor: cursor.nullable() }),
      })
    : z.object({ data: config.row });
  return defineOperation({
    name: `buildkite.${config.name}`,
    contractMajor: 1,
    description: `Read Buildkite ${config.name} for one configured organisation/pipeline`,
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
      "buildkite-http-error",
      "buildkite-rate-limited",
      "buildkite-invalid-response",
      "buildkite-response-too-large",
    ],
    async run(context) {
      const path = config.path(context.input, context.options),
        query = config.query(context.input);
      const response = await context.upstream.request({
        host,
        path: path + (query.size ? `?${query}` : ""),
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      if (response.status === 429) {
        response.body.destroy();
        const waits = response.headers
          .filter(([key]) =>
            [
              "retry-after",
              "ratelimit-reset",
              "ratelimit-user-reset",
              "ratelimit-deepbuildslist-reset",
            ].includes(key.toLowerCase()),
          )
          .map(([, v]) => (/^\d+$/.test(v) ? Number(v) : NaN))
          .filter((v) => Number.isSafeInteger(v) && v >= 0);
        throw new ServiceError(429, "buildkite-rate-limited", "Buildkite rate limit reached", {
          upstream: "may-have-been-sent",
          upstreamStatus: 429,
          ...(waits.length ? { retryAfterSeconds: Math.max(...waits) } : {}),
        });
      }
      const body = await readProviderJson(response, "Buildkite");
      if (!config.mode) {
        const parsed = config.row.safeParse(body);
        if (!parsed.success) throw invalid();
        return { data: parsed.data as z.input<R> };
      }
      if (config.mode === "offset") {
        const parsed = z.array(config.row).safeParse(body);
        if (!parsed.success) throw invalid();
        const next = nextValue(headerNext(response.headers), path, query, "page");
        return {
          items: parsed.data as z.input<R>[],
          pagination: { nextPage: next ? Number(next) : null, nextCursor: null },
        };
      }
      const parsed = z
        .object({
          items: z.array(config.row),
          links: z.object({ next: z.string().nullable().optional() }),
        })
        .safeParse(body);
      if (!parsed.success) throw invalid();
      const next = nextValue(parsed.data.links.next ?? null, path, query, "after");
      return {
        items: parsed.data.items as z.input<R>[],
        pagination: { nextPage: null, nextCursor: next },
      };
    },
  });
}
const base = (o: z.output<typeof options>) =>
  `/organizations/${o.organization}/pipelines/${o.pipeline}`;
const buildBase = (i: { buildNumber: number }, o: z.output<typeof options>) =>
  `${base(o)}/builds/${i.buildNumber}`;
const pageQuery = (i: { page: number; per_page: number }) =>
  new URLSearchParams({ page: String(i.page), per_page: String(i.per_page) });
const noQuery = () => new URLSearchParams();
const builds = z
  .strictObject({
    ...paging,
    branch: z.string().min(1).max(1024).optional(),
    state: z
      .array(
        z.enum([
          "creating",
          "scheduled",
          "running",
          "passed",
          "failing",
          "failed",
          "blocked",
          "canceling",
          "canceled",
          "skipped",
          "not_run",
          "finished",
        ]),
      )
      .min(1)
      .max(12)
      .optional(),
    created_from: z.iso.datetime({ offset: true }).optional(),
    created_to: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    (i) =>
      !i.created_from || !i.created_to || Date.parse(i.created_from) < Date.parse(i.created_to),
    "created_from must precede created_to",
  );
const one = z.strictObject({ buildNumber: number });
const jobInput = z.strictObject({ buildNumber: number, jobId: uuid });
const artifactInput = z.strictObject({
  ...paging,
  buildNumber: number,
  state: z.enum(["new", "error", "finished", "deleted", "expired"]).optional(),
});
const artifactsQuery = (i: z.output<typeof artifactInput>) => {
  const q = pageQuery(i);
  if (i.state) q.set("state", i.state);
  return q;
};
export const buildkiteProvider: ProviderPackage = {
  id: "buildkite",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "pipeline.get",
      input: z.strictObject({}),
      row: pipeline,
      path: (_i, o) => base(o),
      query: noQuery,
      example: {},
    }),
    operation({
      name: "builds.list",
      input: builds,
      row: build,
      path: (_i, o) => `${base(o)}/builds`,
      query: (i) => {
        const q = pageQuery(i);
        q.set("exclude_jobs", "true");
        q.set("exclude_pipeline", "true");
        if (i.branch) q.set("branch", i.branch);
        if (i.state) for (const v of i.state) q.append("state[]", v);
        if (i.created_from) q.set("created_from", i.created_from);
        if (i.created_to) q.set("created_to", i.created_to);
        return q;
      },
      example: {},
      mode: "offset",
    }),
    operation({
      name: "builds.get",
      input: one,
      row: build,
      path: buildBase,
      query: () => new URLSearchParams({ exclude_jobs: "true", exclude_pipeline: "true" }),
      example: { buildNumber: 1 },
    }),
    operation({
      name: "jobs.list",
      input: z.strictObject({
        buildNumber: number,
        per_page: paging.per_page,
        after: cursor.optional(),
        state: z.array(jobStates).min(1).max(22).optional(),
        include_retried_jobs: z.boolean().default(true),
        step_key: z.string().min(1).max(255).optional(),
      }),
      row: job,
      path: (i, o) => `${buildBase(i, o)}/jobs`,
      query: (i) => {
        const q = new URLSearchParams({
          per_page: String(i.per_page),
          include_retried_jobs: String(i.include_retried_jobs),
        });
        if (i.after) q.set("after", i.after);
        if (i.state) for (const v of i.state) q.append("state[]", v);
        if (i.step_key) q.set("step_key", i.step_key);
        return q;
      },
      example: { buildNumber: 1 },
      mode: "cursor",
    }),
    operation({
      name: "jobs.get",
      input: jobInput,
      row: job,
      path: (i, o) => `${buildBase(i, o)}/jobs/${i.jobId}`,
      query: noQuery,
      example: { buildNumber: 1, jobId: "11111111-1111-4111-8111-111111111111" },
    }),
    operation({
      name: "artifacts.list",
      input: artifactInput,
      row: artifact,
      path: (i, o) => `${buildBase(i, o)}/artifacts`,
      query: artifactsQuery,
      example: { buildNumber: 1 },
      mode: "offset",
    }),
    operation({
      name: "jobs.artifacts",
      input: artifactInput.extend({ jobId: uuid }),
      row: artifact,
      path: (i, o) => `${buildBase(i, o)}/jobs/${i.jobId}/artifacts`,
      query: artifactsQuery,
      example: { buildNumber: 1, jobId: "11111111-1111-4111-8111-111111111111" },
      mode: "offset",
    }),
  ],
};
