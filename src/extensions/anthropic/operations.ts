import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const host = "https://api.anthropic.com";
export const anthropicVersion = "2026-10-21";
const options = z.strictObject({
  workspaceId: z
    .string()
    .regex(/^wrkspc_[A-Za-z0-9]{1,128}$/)
    .optional(),
});
const text = z.strictObject({ type: z.literal("text"), text: z.string().min(1) });
const conversation = {
  model: z.string().min(1).max(256),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(["user", "assistant"]),
        content: z.union([z.string().min(1), z.array(text).min(1)]),
      }),
    )
    .min(1),
  system: z.string().optional(),
};
const outputBlock = z.object({ type: z.string(), text: z.string().optional() }).catchall(z.json());
const message = z
  .object({
    id: z.string(),
    type: z.literal("message"),
    role: z.literal("assistant"),
    model: z.string(),
    content: z.array(outputBlock),
    stop_reason: z.string().nullable(),
    stop_sequence: z.string().nullable(),
    usage: z
      .object({ input_tokens: z.number().nonnegative(), output_tokens: z.number().nonnegative() })
      .catchall(z.json()),
  })
  .catchall(z.json());
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];

async function request(
  context: ProviderContext,
  workspaceId: string | undefined,
  path: string,
  body?: unknown,
) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: body === undefined ? "GET" : "POST",
      headers: [
        ["accept", "application/json"],
        ["anthropic-version", anthropicVersion],
        ...(workspaceId ? [["anthropic-workspace-id", workspaceId] as [string, string]] : []),
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  run(
    context: ProviderContext,
    input: z.output<I>,
    workspaceId: string | undefined,
  ): Promise<unknown>;
}) {
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const value = await config.run(context, context.input, context.options.workspaceId);
      if (!config.output.safeParse(value).success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Claude API returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}

export const anthropicProvider: ProviderPackage = {
  id: "anthropic",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "anthropic.models.list",
      description: "List one page of Claude API model metadata available to the credential",
      input: z.strictObject({
        after_id: z.string().min(1).max(256).optional(),
        before_id: z.string().min(1).max(256).optional(),
        limit: z.int().min(1).max(1000).optional(),
      }),
      output: z
        .object({
          data: z.array(
            z
              .object({ id: z.string(), type: z.literal("model"), display_name: z.string() })
              .catchall(z.json()),
          ),
          has_more: z.boolean(),
          first_id: z.string().nullable(),
          last_id: z.string().nullable(),
        })
        .catchall(z.json()),
      example: { limit: 20 },
      run: (context, input, workspaceId) => {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(input))
          if (value !== undefined) params.set(key, String(value));
        return request(context, workspaceId, `/v1/models${params.size ? `?${params}` : ""}`);
      },
    }),
    operation({
      name: "anthropic.messages.create",
      description:
        "Generate one non-streamed response from an explicit Claude model and text conversation; never execute tools",
      input: z.strictObject({
        ...conversation,
        max_tokens: z.int().positive(),
        stop_sequences: z.array(z.string()).max(100).optional(),
      }),
      output: message,
      example: {
        model: "CHOOSE_A_MODEL_ID_FROM_DISCOVERY",
        max_tokens: 256,
        messages: [{ role: "user", content: "Summarize this report." }],
      },
      run: (context, input, workspaceId) =>
        request(context, workspaceId, "/v1/messages", { ...input, stream: false }),
    }),
    operation({
      name: "anthropic.messages.count-tokens",
      description:
        "Count input tokens for an explicit Claude model and text conversation without generating a message",
      input: z.strictObject(conversation),
      output: z.object({ input_tokens: z.int().nonnegative() }).catchall(z.json()),
      example: {
        model: "CHOOSE_A_MODEL_ID_FROM_DISCOVERY",
        messages: [{ role: "user", content: "Summarize this report." }],
      },
      run: (context, input, workspaceId) =>
        request(context, workspaceId, "/v1/messages/count_tokens", input),
    }),
  ],
};
