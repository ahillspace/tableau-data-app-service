import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const binding = z.strictObject({
  region: z.enum([
    "us-east-1",
    "us-east-2",
    "us-west-2",
    "eu-west-1",
    "eu-central-1",
    "ap-southeast-2",
  ]),
  modelId: z
    .string()
    .max(180)
    .regex(/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/),
});
const prompts = z.strictObject({
  messages: z
    .array(
      z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(100000) }),
    )
    .min(1)
    .max(64),
  system: z.string().min(1).max(16000).optional(),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
const errors = [
  "bedrock-http-error",
  "bedrock-rate-limited",
  "bedrock-invalid-response",
  "bedrock-response-too-large",
];
const result = z.object({
  stopReason: z.string().min(1),
  output: z.object({
    message: z.object({
      role: z.literal("assistant"),
      content: z.array(z.record(z.string(), z.json())),
    }),
  }),
  usage: z
    .object({
      inputTokens: z.int().nonnegative(),
      outputTokens: z.int().nonnegative(),
      totalTokens: z.int().nonnegative(),
    })
    .catchall(z.json()),
  metrics: z.object({ latencyMs: z.int().nonnegative() }).catchall(z.json()),
  additionalModelResponseFields: z.json().optional(),
});
const countResult = z.object({ inputTokens: z.int().nonnegative() });
function messages(input: z.output<typeof prompts>) {
  return {
    messages: input.messages.map((m) => ({ role: m.role, content: [{ text: m.text }] })),
    ...(input.system ? { system: [{ text: input.system }] } : {}),
  };
}
async function post<O extends z.ZodType>(
  context: ProviderContext,
  options: z.output<typeof binding>,
  action: "converse" | "count-tokens",
  body: unknown,
  schema: O,
) {
  const raw = await readProviderJson(
    await context.upstream.request({
      host: `https://bedrock-runtime.${options.region}.amazonaws.com`,
      method: "POST",
      path: `/model/${encodeURIComponent(options.modelId)}/${action}`,
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json"],
      ],
      body: JSON.stringify(body),
    }),
    "Bedrock",
  );
  const value = schema.safeParse(raw);
  if (!value.success)
    throw new ServiceError(
      502,
      "bedrock-invalid-response",
      "Bedrock returned an unexpected inference result",
      { upstream: "may-have-been-sent" },
    );
  return value.data;
}
export const bedrockProvider: ProviderPackage = {
  id: "bedrock",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "bedrock.converse",
      contractMajor: 1,
      description:
        "Run a text conversation using an approved regional foundation model or inference profile. Returns ordered content, stop reason, token use and latency.",
      requirements,
      errors,
      options: binding.extend({
        maxOutputTokens: z.int().min(1).max(65536).default(2048),
        guardrail: z
          .strictObject({
            guardrailIdentifier: z.string().regex(/^[a-z0-9]{1,64}$/),
            guardrailVersion: z.string().regex(/^[1-9][0-9]{0,7}$/),
          })
          .optional(),
      }),
      input: prompts.extend({ maxTokens: z.int().positive().max(65536).optional() }),
      output: result,
      example: {
        messages: [{ role: "user", text: "Summarize the revenue change in this table." }],
        maxTokens: 256,
      },
      async run(context) {
        const maxTokens = context.input.maxTokens ?? context.options.maxOutputTokens;
        if (maxTokens > context.options.maxOutputTokens)
          throw new ServiceError(
            400,
            "invalid-request",
            "The requested output exceeds this model binding's token limit",
            { upstream: "not-sent" },
          );
        return post(
          context,
          context.options,
          "converse",
          {
            ...messages(context.input),
            inferenceConfig: { maxTokens },
            ...(context.options.guardrail ? { guardrailConfig: context.options.guardrail } : {}),
          },
          result,
        );
      },
    }),
    defineOperation({
      name: "bedrock.tokens.count",
      contractMajor: 1,
      description:
        "Count input tokens for a Bedrock Runtime model supporting CountTokens. Uses the Converse input shape and makes no inference request.",
      requirements,
      errors,
      options: binding,
      input: prompts,
      output: countResult,
      example: { messages: [{ role: "user", text: "Summarize the table." }] },
      run: (context) =>
        post(
          context,
          context.options,
          "count-tokens",
          { input: { converse: messages(context.input) } },
          countResult,
        ),
    }),
  ],
};
