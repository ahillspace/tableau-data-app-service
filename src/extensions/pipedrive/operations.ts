import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  companyDomain: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
});
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(16384);
const paging = { limit: z.number().int().min(1).max(500).default(100), cursor: cursor.optional() };
const nullableDate = z.string().nullable().optional();
const deal = z.object({
  id,
  title: z.string(),
  owner_id: id.optional(),
  person_id: id.nullable().optional(),
  org_id: id.nullable().optional(),
  pipeline_id: id.optional(),
  stage_id: id.optional(),
  value: z.number().optional(),
  currency: z.string().optional(),
  status: z.string().optional(),
  probability: z.number().nullable().optional(),
  is_deleted: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  add_time: nullableDate,
  update_time: nullableDate,
  stage_change_time: nullableDate,
  close_time: nullableDate,
  won_time: nullableDate,
  lost_time: nullableDate,
  expected_close_date: nullableDate,
  arr: z.number().nullable().optional(),
  mrr: z.number().nullable().optional(),
  acv: z.number().nullable().optional(),
});
const pipeline = z.object({
  id,
  name: z.string(),
  order_nr: z.number().int().optional(),
  is_deleted: z.boolean().optional(),
  is_deal_probability_enabled: z.boolean().optional(),
  add_time: nullableDate,
  update_time: nullableDate,
});
const stage = z.object({
  id,
  name: z.string(),
  pipeline_id: id,
  order_nr: z.number().int().optional(),
  is_deleted: z.boolean().optional(),
  deal_probability: z.number().nullable().optional(),
  is_deal_rot_enabled: z.boolean().optional(),
  days_to_rotten: z.number().int().nullable().optional(),
  add_time: nullableDate,
  update_time: nullableDate,
});
function invalid() {
  return new ServiceError(
    502,
    "pipedrive-invalid-response",
    "Pipedrive returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, R extends z.ZodType>(
  name: string,
  input: I,
  row: R,
  path: (i: z.output<I>) => string,
  query: (i: z.output<I>) => URLSearchParams,
  example: z.JSONType,
  list = false,
) {
  const output = list
    ? z.object({ data: z.array(row), nextCursor: cursor.nullable() })
    : z.object({ data: row });
  return defineOperation({
    name: `pipedrive.${name}`,
    contractMajor: 1,
    description: `Read Pipedrive ${name} within the operator-bound company`,
    requirements: {
      authentication: ["static", "authorization_code"],
      credentialPlacements: ["header", "bearer"],
      connection: true,
    },
    options,
    input,
    output,
    example,
    errors: [
      "pipedrive-http-error",
      "pipedrive-rate-limited",
      "pipedrive-invalid-response",
      "pipedrive-response-too-large",
      "pipedrive-api-error",
    ],
    async run(context) {
      const q = query(context.input);
      const target = path(context.input) + (q.size ? `?${q}` : "");
      const body = await readProviderJson(
        await context.upstream.request({
          host: `https://${context.options.companyDomain}.pipedrive.com/api/v2`,
          path: target,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
        "Pipedrive",
      );
      const envelope = z.object({ success: z.boolean() }).safeParse(body);
      if (!envelope.success) throw invalid();
      if (!envelope.data.success)
        throw new ServiceError(
          502,
          "pipedrive-api-error",
          "Pipedrive reported an unsuccessful request",
          { upstream: "may-have-been-sent" },
        );
      if (list) {
        const parsed = z
          .object({
            data: z.array(row),
            additional_data: z.object({ next_cursor: cursor.nullable() }),
          })
          .safeParse(body);
        if (!parsed.success) throw invalid();
        const next = parsed.data.additional_data.next_cursor;
        if (next && next === (context.input as { cursor?: string }).cursor) throw invalid();
        return { data: parsed.data.data as z.input<R>[], nextCursor: next };
      }
      const parsed = z.object({ data: row }).safeParse(body);
      if (!parsed.success) throw invalid();
      return { data: (parsed.data as { data: z.output<R> }).data as z.input<R> };
    },
  });
}
const pageQuery = (i: { limit: number; cursor?: string | undefined }) =>
  new URLSearchParams({
    limit: String(i.limit),
    sort_by: "id",
    sort_direction: "asc",
    ...(i.cursor ? { cursor: i.cursor } : {}),
  });
const dealsInput = z
  .strictObject({
    ...paging,
    pipeline_id: id.optional(),
    stage_id: id.optional(),
    owner_id: id.optional(),
    org_id: id.optional(),
    person_id: id.optional(),
    status: z
      .array(z.enum(["open", "won", "lost", "deleted"]))
      .min(1)
      .max(4)
      .optional(),
    updated_since: z.iso.datetime({ offset: true, precision: 0 }).optional(),
    updated_until: z.iso.datetime({ offset: true, precision: 0 }).optional(),
  })
  .refine(
    (i) =>
      !i.updated_since ||
      !i.updated_until ||
      Date.parse(i.updated_since) <= Date.parse(i.updated_until),
    "updated_since must not exceed updated_until",
  );
const dealsQuery = (i: z.output<typeof dealsInput>) => {
  const q = pageQuery(i);
  for (const key of [
    "pipeline_id",
    "stage_id",
    "owner_id",
    "org_id",
    "person_id",
    "updated_since",
    "updated_until",
  ] as const)
    if (i[key] !== undefined) q.set(key, String(i[key]));
  if (i.status) q.set("status", i.status.join(","));
  return q;
};
const emptyQuery = () => new URLSearchParams();
const one = z.strictObject({ id });
export const pipedriveProvider: ProviderPackage = {
  id: "pipedrive",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("deals.list", dealsInput, deal, () => "/deals", dealsQuery, {}, true),
    operation("deals.archived", dealsInput, deal, () => "/deals/archived", dealsQuery, {}, true),
    operation("deals.get", one, deal, (i) => `/deals/${i.id}`, emptyQuery, { id: 1 }),
    operation(
      "pipelines.list",
      z.strictObject(paging),
      pipeline,
      () => "/pipelines",
      pageQuery,
      {},
      true,
    ),
    operation("pipelines.get", one, pipeline, (i) => `/pipelines/${i.id}`, emptyQuery, { id: 1 }),
    operation(
      "stages.list",
      z.strictObject({ ...paging, pipeline_id: id.optional() }),
      stage,
      () => "/stages",
      (i) => {
        const q = pageQuery(i);
        if (i.pipeline_id) q.set("pipeline_id", String(i.pipeline_id));
        return q;
      },
      {},
      true,
    ),
    operation("stages.get", one, stage, (i) => `/stages/${i.id}`, emptyQuery, { id: 1 }),
  ],
};
