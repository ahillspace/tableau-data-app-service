import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const model = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .max(200)
  .refine((v) => !v.startsWith("openrouter/"));
const price = z.string().regex(/^(0|[1-9][0-9]{0,5})(\.[0-9]{1,8})?$/);
const schema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  schema: z.record(z.string(), z.json()).refine((v) => JSON.stringify(v).length <= 16000),
  strict: z.literal(true),
});
const options = z.strictObject({
  models: z.array(model).min(1).max(20),
  provider: z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,127}$/),
  maxCompletionTokens: z.number().int().min(16).max(8192).default(1024),
  maxPromptPricePerMillion: price,
  maxCompletionPricePerMillion: price,
  jsonSchema: schema.optional(),
});
const input = z.strictObject({
  model,
  messages: z
    .array(
      z.strictObject({
        role: z.enum(["system", "user", "assistant"]),
        content: z.string().min(1).max(20000),
      }),
    )
    .min(1)
    .max(32)
    .refine((v) => v.reduce((a, m) => a + m.content.length, 0) <= 100000),
  format: z.enum(["text", "json_schema"]).default("text"),
});
const count = z.number().int().nonnegative();
const usage = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  total_tokens: count,
  cost: z.number().nonnegative().nullish(),
  is_byok: z.boolean().optional(),
  completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
  prompt_tokens_details: z
    .object({ cached_tokens: count.optional(), cache_write_tokens: count.optional() })
    .nullish(),
  cost_details: z
    .object({
      upstream_inference_cost: z.number().nullish(),
      upstream_inference_prompt_cost: z.number().nullish(),
      upstream_inference_completions_cost: z.number().nullish(),
    })
    .nullish(),
});
const error = z.object({ code: z.number().int().optional() });
const choice = z.object({
  index: z.literal(0),
  finish_reason: z.string().nullable(),
  native_finish_reason: z.string().nullable().optional(),
  message: z
    .object({
      role: z.literal("assistant"),
      content: z.string().nullable(),
      refusal: z.string().nullable().optional(),
    })
    .optional(),
  error: error.optional(),
});
const completion = z.object({
  id: z.string().max(256).optional(),
  object: z.literal("chat.completion").optional(),
  created: count.optional(),
  model: z.string().optional(),
  choices: z.array(choice).max(1).default([]),
  usage: usage.optional(),
  error: error.optional(),
});
const metadata = z.object({
  id: z.string(),
  name: z.string(),
  context_length: count.nullable(),
  supported_parameters: z.array(z.string()).max(200).optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  pricing: z.object({ prompt: z.string(), completion: z.string(), request: z.string().optional() }),
  top_provider: z
    .object({
      max_completion_tokens: count.nullable().optional(),
      context_length: count.nullable().optional(),
      is_moderated: z.boolean().optional(),
    })
    .optional(),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  ownership: ["shared"] as const,
  connection: true,
};
function invalid(): never {
  throw new ServiceError(
    502,
    "openrouter-invalid-response",
    "OpenRouter returned unexpected bounded completion/model metadata",
    { upstream: "may-have-been-sent" },
  );
}
async function catalog(upstream: ProviderContext["upstream"]) {
  const p = z.object({ data: z.array(metadata).max(10000) }).safeParse(
    await readProviderJson(
      await upstream.request({
        host: "https://openrouter.ai/api/v1/models",
        path: "",
        method: "GET",
        headers: [["accept", "application/json"]],
      }),
      "OpenRouter",
    ),
  );
  if (!p.success) invalid();
  return p.data.data;
}
export const openrouterProvider: ProviderPackage = {
  id: "openrouter",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "openrouter.chat.complete",
      contractMajor: 1,
      description:
        "Generate bounded text/code or capability-checked strict JSON through one approved OpenRouter provider with no fallbacks and explicit data/cost constraints.",
      requirements,
      options,
      input,
      output: completion.extend({ outcome: z.enum(["complete", "partial", "error"]) }),
      example: {
        model: "openai/gpt-4o-mini",
        messages: [
          { role: "user", content: "Summarize this supplied report: revenue rose from 40 to 43." },
        ],
      },
      async run({ input, options, upstream }) {
        if (
          !options.models.includes(input.model) ||
          (input.format === "json_schema" && !options.jsonSchema)
        )
          throw new ServiceError(
            400,
            "openrouter-model-not-allowed",
            "Choose an approved model and structured-output configuration",
            { upstream: "not-sent" },
          );
        if (input.format === "json_schema") {
          const models = await catalog(upstream),
            m = models.find((v) => v.id === input.model);
          if (
            !m?.supported_parameters?.includes("response_format") ||
            !m.supported_parameters.includes("structured_outputs")
          )
            throw new ServiceError(
              400,
              "openrouter-schema-not-supported",
              "Catalog does not advertise structured outputs for this model",
              { upstream: "not-sent" },
            );
        }
        const response = await upstream.request({
          host: "https://openrouter.ai/api/v1/chat/completions",
          path: "",
          method: "POST",
          headers: [
            ["content-type", "application/json"],
            ["accept", "application/json"],
          ],
          body: JSON.stringify({
            model: input.model,
            messages: input.messages,
            max_completion_tokens: options.maxCompletionTokens,
            stream: false,
            tool_choice: "none",
            plugins: [],
            provider: {
              only: [options.provider],
              order: [options.provider],
              allow_fallbacks: false,
              require_parameters: true,
              data_collection: "deny",
              zdr: true,
              max_price: {
                prompt: options.maxPromptPricePerMillion,
                completion: options.maxCompletionPricePerMillion,
              },
            },
            ...(input.format === "json_schema"
              ? { response_format: { type: "json_schema", json_schema: options.jsonSchema } }
              : {}),
          }),
        });
        const p = completion.safeParse(await readProviderJson(response, "OpenRouter"));
        if (!p.success) invalid();
        const c = p.data.choices[0];
        if (p.data.model && p.data.model !== input.model) invalid();
        if (p.data.error || c?.error || c?.finish_reason === "error")
          return {
            ...p.data,
            outcome: c?.message?.content ? ("partial" as const) : ("error" as const),
          };
        if (!p.data.id || !p.data.model || !c?.message) invalid();
        return {
          ...p.data,
          outcome:
            c.finish_reason === "stop" && c.message.content !== null && !c.message.refusal
              ? ("complete" as const)
              : ("partial" as const),
        };
      },
    }),
    defineOperation({
      name: "openrouter.models.list",
      contractMajor: 1,
      description:
        "Project approved model context, capability and native price metadata without treating catalog presence as account/provider authorization.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({ data: z.array(metadata).max(20) }),
      example: {},
      async run({ options, upstream }) {
        return { data: (await catalog(upstream)).filter((x) => options.models.includes(x.id)) };
      },
    }),
  ],
};
