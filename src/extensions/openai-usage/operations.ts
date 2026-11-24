import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const seconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const input = z
  .strictObject({
    start_time: seconds,
    end_time: seconds,
    limit: z.number().int().min(1).max(31).default(7),
    page: z.string().min(1).max(8192).optional(),
  })
  .refine(
    (v) =>
      v.start_time < v.end_time &&
      v.end_time - v.start_time <= 31 * 86400 &&
      v.start_time % 86400 === 0 &&
      v.end_time % 86400 === 0,
    "Use UTC-midnight boundaries and an increasing range of at most 31 days",
  );
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usage = z.object({
  object: z.literal("organization.usage.completions.result"),
  input_tokens: count,
  output_tokens: count,
  num_model_requests: count,
  input_cached_tokens: count.nullable().optional(),
  input_cache_write_tokens: count.nullable().optional(),
  input_audio_tokens: count.nullable().optional(),
  output_audio_tokens: count.nullable().optional(),
  model: z.string().nullable().optional(),
  project_id: z.string().nullable().optional(),
  batch: z.boolean().nullable().optional(),
  service_tier: z.string().nullable().optional(),
});
const cost = z.object({
  object: z.literal("organization.costs.result"),
  amount: z
    .object({
      value: z.number().finite().nullable().optional(),
      currency: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  project_id: z.string().nullable().optional(),
  line_item: z.string().nullable().optional(),
});
function operation(costs: boolean) {
  const host = costs
    ? "https://api.openai.com/v1/organization/costs"
    : "https://api.openai.com/v1/organization/usage";
  const options = z
    .strictObject({
      projectIds: z
        .array(z.string().regex(/^proj_[A-Za-z0-9_-]{1,256}$/))
        .max(20)
        .default([]),
      groupBy: z
        .array(
          costs
            ? z.enum(["project_id", "line_item"])
            : z.enum(["project_id", "model", "batch", "service_tier"]),
        )
        .max(4)
        .default(costs ? ["project_id", "line_item"] : ["model"]),
    })
    .refine(
      (v) => new Set(v.groupBy).size === v.groupBy.length,
      "Group dimensions must be distinct",
    );
  const result = z.object({
    object: z.literal("page"),
    data: z
      .array(
        z.object({
          object: z.literal("bucket"),
          start_time: seconds,
          end_time: seconds,
          results: z.array(costs ? cost : usage).max(1000),
        }),
      )
      .max(31),
    has_more: z.boolean(),
    next_page: z.string().min(1).max(8192).nullable().optional(),
  });
  return defineOperation({
    name: `openai-usage.${costs ? "costs" : "completions"}`,
    contractMajor: 1,
    description:
      "Read one daily OpenAI organization API reporting page with approved project/group dimensions; no inference or general administration.",
    requirements: {
      apiHosts: [host],
      authentication: ["static"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    options,
    input,
    output: z.object({ httpStatus: z.number().int(), result }),
    example: { start_time: 1767225600, end_time: 1767312000 },
    async run({ input, options, upstream }) {
      const q = new URLSearchParams({
        start_time: String(input.start_time),
        end_time: String(input.end_time),
        bucket_width: "1d",
        limit: String(input.limit),
      });
      if (input.page) q.set("page", input.page);
      for (const id of options.projectIds) q.append("project_ids", id);
      for (const field of options.groupBy) q.append("group_by", field);
      const response = await upstream.request({
        host,
        path: `${costs ? "" : "/completions"}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = result.safeParse(await readProviderJson(response, "OpenAIUsage"));
      if (
        !parsed.success ||
        parsed.data.data.length > input.limit ||
        (parsed.data.has_more && !parsed.data.next_page) ||
        (parsed.data.next_page && parsed.data.next_page === input.page)
      )
        throw new ServiceError(
          502,
          "openai-usage-invalid-response",
          "OpenAI returned an unexpected bounded usage page",
          { upstream: "may-have-been-sent" },
        );
      for (const b of parsed.data.data)
        if (
          b.start_time < input.start_time ||
          b.end_time > input.end_time ||
          b.start_time >= b.end_time ||
          b.results.some(
            (r) =>
              options.projectIds.length &&
              "project_id" in r &&
              r.project_id !== null &&
              r.project_id !== undefined &&
              !options.projectIds.includes(r.project_id),
          )
        )
          throw new ServiceError(
            502,
            "openai-usage-binding-mismatch",
            "OpenAI returned reporting data outside the requested binding",
            { upstream: "may-have-been-sent" },
          );
      return { httpStatus: response.status, result: parsed.data };
    },
  });
}
export const openaiUsageProvider: ProviderPackage = {
  id: "openai-usage",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
