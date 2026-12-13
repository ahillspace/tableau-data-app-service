import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const hosts = {
  chat: "https://api.groq.com/openai/v1/chat/completions",
  models: "https://api.groq.com/openai/v1/models",
};
const model = z.enum([
  "llama-3.1-8b-instant",
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
]);
const schema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  schema: z.record(z.string(), z.json()).refine((v) => JSON.stringify(v).length <= 16000),
  strict: z.literal(true),
});
const options = z.strictObject({
  models: z.array(model).min(1).max(4),
  maxCompletionTokens: z.number().int().min(1).max(8192).default(1024),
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
  queue_time: z.number().nonnegative().optional(),
  prompt_time: z.number().nonnegative().optional(),
  completion_time: z.number().nonnegative().optional(),
  total_time: z.number().nonnegative().optional(),
  completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
  prompt_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
});
const result = z.object({
  id: z.string(),
  object: z.literal("chat.completion"),
  created: count,
  model: z.string(),
  choices: z
    .array(
      z.object({
        index: z.literal(0),
        finish_reason: z.string(),
        message: z.object({
          role: z.literal("assistant"),
          content: z.string().nullable(),
          refusal: z.string().nullable().optional(),
        }),
      }),
    )
    .length(1),
  usage,
});
const metadata = z.object({
  id: z.string(),
  object: z.string().optional(),
  created: count.optional(),
  owned_by: z.string().optional(),
  active: z.boolean().optional(),
  context_window: count.optional(),
  max_completion_tokens: count.optional(),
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
    "groq-invalid-response",
    "Groq returned unexpected bounded completion/model metadata",
    { upstream: "may-have-been-sent" },
  );
}
export const groqProvider: ProviderPackage = {
  id: "groq",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "groq.chat.complete",
      contractMajor: 1,
      description:
        "Generate bounded text/code or operator-defined strict JSON with an approved Groq model; retain finish reasons and usage without tools or fallback.",
      requirements: { ...requirements, apiHosts: [hosts.chat] },
      options,
      input,
      output: result.extend({ complete: z.boolean() }),
      example: {
        model: "llama-3.1-8b-instant",
        messages: [
          { role: "user", content: "Summarize this supplied report: revenue rose from 40 to 43." },
        ],
      },
      async run({ input, options, upstream }) {
        if (
          !options.models.includes(input.model) ||
          (input.format === "json_schema" &&
            (!options.jsonSchema ||
              !["openai/gpt-oss-20b", "openai/gpt-oss-120b"].includes(input.model)))
        )
          throw new ServiceError(
            400,
            "groq-model-not-allowed",
            "Choose an approved model and verified structured-output configuration",
            { upstream: "not-sent" },
          );
        const response = await upstream.request({
          host: hosts.chat,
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
            n: 1,
            stream: false,
            tool_choice: "none",
            response_format:
              input.format === "json_schema"
                ? { type: "json_schema", json_schema: options.jsonSchema }
                : { type: "text" },
          }),
        });
        const p = result.safeParse(await readProviderJson(response, "Groq"));
        if (!p.success || p.data.model !== input.model) invalid();
        return {
          ...p.data,
          complete:
            p.data.choices[0]!.finish_reason === "stop" &&
            p.data.choices[0]!.message.content !== null &&
            !p.data.choices[0]!.message.refusal,
        };
      },
    }),
    defineOperation({
      name: "groq.models.list",
      contractMajor: 1,
      description:
        "Return only operator-approved Groq model metadata from one bounded catalog response.",
      requirements: { ...requirements, apiHosts: [hosts.models] },
      options,
      input: z.strictObject({}),
      output: z.object({ data: z.array(metadata).max(4) }),
      example: {},
      async run({ options, upstream }) {
        const raw = await readProviderJson(
          await upstream.request({
            host: hosts.models,
            path: "",
            method: "GET",
            headers: [["accept", "application/json"]],
          }),
          "Groq",
        );
        const p = z.object({ data: z.array(metadata).max(1000) }).safeParse(raw);
        if (!p.success) invalid();
        return {
          data: p.data.data.filter((x) => options.models.includes(x.id as z.infer<typeof model>)),
        };
      },
    }),
  ],
};
