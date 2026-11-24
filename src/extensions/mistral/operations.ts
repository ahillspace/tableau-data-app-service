import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const host = "https://api.mistral.ai";
const model = z
  .string()
  .min(1)
  .max(150)
  .regex(/^[A-Za-z0-9_.:/-]+$/);
const usage = z
  .object({
    prompt_tokens: z.int().nonnegative(),
    completion_tokens: z.int().nonnegative(),
    total_tokens: z.int().nonnegative(),
  })
  .catchall(z.json());
const chunk = z.object({ type: z.string() }).catchall(z.json());
const content = z.union([z.string(), z.null(), z.array(chunk).max(200)]);
const message = z.object({
  role: z.string().nullish(),
  content: content.optional(),
  tool_calls: z.array(z.record(z.string(), z.json())).max(100).nullish(),
  tool_call_id: z.string().nullish(),
  index: z.int().nullish(),
});
const chat = z.object({
  id: z.string(),
  object: z.string(),
  model: z.string(),
  created: z.int(),
  usage,
  choices: z
    .array(
      z.object({
        index: z.int().nonnegative(),
        finish_reason: z.string(),
        message: message.optional(),
        messages: z.array(message).max(100).optional(),
      }),
    )
    .min(1)
    .max(1),
});
const embedding = z.object({
  id: z.string(),
  object: z.string(),
  model: z.string(),
  usage,
  data: z
    .array(
      z.object({
        object: z.string().optional(),
        index: z.int().nonnegative(),
        embedding: z.array(z.number().finite()).min(1).max(8192),
      }),
    )
    .max(32),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
  apiHosts: [host],
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Mistral completion/vector/index/usage response",
    { upstream: "may-have-been-sent" },
  );
}
async function request(ctx: ProviderContext, path: string, body: unknown) {
  return readProviderJson(
    await ctx.upstream.request({
      host,
      path,
      method: "POST",
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json"],
      ],
      body: JSON.stringify(body),
    }),
  );
}
export const mistralProvider: ProviderPackage = {
  id: "mistral",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "mistral.chat.complete",
      contractMajor: 1,
      description:
        "Generate bounded text or schema-formatted data with operator-selected model/max_tokens; retain native ordered messages/chunks, finish reasons and usage without executing tools.",
      requirements,
      errors,
      options: z.strictObject({ model, maxTokens: z.int().min(1).max(8192) }),
      input: z.strictObject({
        messages: z
          .array(
            z.strictObject({
              role: z.enum(["system", "user", "assistant"]),
              content: z.string().min(1).max(20000),
            }),
          )
          .min(1)
          .max(32)
          .refine((v) => v.reduce((n, m) => n + m.content.length, 0) <= 100000),
        responseFormat: z
          .union([
            z.strictObject({ type: z.literal("text") }),
            z.strictObject({
              type: z.literal("json_schema"),
              json_schema: z.strictObject({
                name: z
                  .string()
                  .min(1)
                  .max(100)
                  .regex(/^[A-Za-z0-9_-]+$/),
                schema: z
                  .record(z.string(), z.json())
                  .refine((v) => JSON.stringify(v).length <= 16000),
                strict: z.literal(true),
              }),
            }),
          ])
          .default({ type: "text" }),
      }),
      output: chat.extend({ complete: z.boolean() }),
      example: {
        messages: [
          { role: "user", content: "Summarize this supplied report: revenue rose from 40 to 43." },
        ],
      },
      async run(ctx) {
        const raw = await request(ctx, "/v1/chat/completions", {
          model: ctx.options.model,
          max_tokens: ctx.options.maxTokens,
          messages: ctx.input.messages,
          response_format: ctx.input.responseFormat,
          stream: false,
          n: 1,
          tool_choice: "none",
        });
        const p = chat.safeParse(raw);
        if (
          !p.success ||
          new Set(p.data.choices.map((c) => c.index)).size !== p.data.choices.length ||
          p.data.choices.some((c) => (!c.message && !c.messages) || c.index !== 0)
        )
          throw invalid();
        const complete = p.data.choices.every(
          (c) =>
            c.finish_reason === "stop" &&
            !c.message?.tool_calls?.length &&
            !c.messages?.some((m) => m.tool_calls?.length),
        );
        return { ...p.data, complete };
      },
    }),
    defineOperation({
      name: "mistral.embeddings.create",
      contractMajor: 1,
      description:
        "Embed bounded texts using an operator-selected model/dimension, preserving index order and native token usage; no vector-store writes.",
      requirements,
      errors,
      options: z.strictObject({
        model,
        dimensions: z.int().min(1).max(8192),
        requestOutputDimension: z.boolean().default(false),
      }),
      input: z.strictObject({
        texts: z
          .array(z.string().min(1).max(20000))
          .min(1)
          .max(32)
          .refine((v) => v.reduce((n, s) => n + s.length, 0) <= 100000),
      }),
      output: embedding,
      example: { texts: ["Quarterly revenue rose.", "Headcount fell."] },
      async run(ctx) {
        const raw = await request(ctx, "/v1/embeddings", {
          model: ctx.options.model,
          input: ctx.input.texts,
          encoding_format: "float",
          output_dtype: "float",
          ...(ctx.options.requestOutputDimension
            ? { output_dimension: ctx.options.dimensions }
            : {}),
        });
        const p = embedding.safeParse(raw);
        if (
          !p.success ||
          p.data.data.length !== ctx.input.texts.length ||
          new Set(p.data.data.map((d) => d.index)).size !== p.data.data.length ||
          p.data.data.some(
            (d) =>
              d.index >= ctx.input.texts.length || d.embedding.length !== ctx.options.dimensions,
          )
        )
          throw invalid();
        return { ...p.data, data: p.data.data.toSorted((a, b) => a.index - b.index) };
      },
    }),
  ],
};
