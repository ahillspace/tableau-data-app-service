import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://api.openai.com/v1";
const options = z.strictObject({
  organization: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  project: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
type Options = z.output<typeof options>;
const model = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_.:-]+$/)
  .refine((value) => value !== "." && value !== "..");
const responseId = z.string().regex(/^resp_[A-Za-z0-9_-]+$/);
const textContent = z.union([
  z.string(),
  z.array(z.strictObject({ type: z.literal("input_text"), text: z.string() })),
]);
const input = z.union([
  z.string(),
  z.array(
    z.strictObject({
      type: z.literal("message").optional(),
      role: z.enum(["user", "assistant", "system", "developer"]),
      content: textContent,
      phase: z.enum(["commentary", "final_answer"]).nullable().optional(),
    }),
  ),
]);
const format = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text") }),
  z.strictObject({ type: z.literal("json_object") }),
  z.strictObject({
    type: z.literal("json_schema"),
    name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    schema: z.record(z.string(), z.json()),
    strict: z.boolean().nullable().optional(),
    description: z.string().optional(),
  }),
]);
const text = z.strictObject({
  format: format.optional(),
  verbosity: z.enum(["low", "medium", "high"]).optional(),
});
const reasoning = z.strictObject({
  effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  summary: z.enum(["auto", "concise", "detailed"]).nullable().optional(),
});
const common = {
  model,
  input,
  instructions: z.string().optional(),
  previous_response_id: responseId.optional(),
  text: text.optional(),
  reasoning: reasoning.optional(),
  truncation: z.enum(["auto", "disabled"]).optional(),
};
const usage = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
  })
  .catchall(z.json());
const response = z
  .object({
    id: z.string(),
    object: z.literal("response"),
    status: z.string(),
    model: z.string(),
    output: z.array(z.json()),
    usage: usage.nullable().optional(),
  })
  .catchall(z.json());
const modelOutput = z
  .object({
    id: z.string(),
    object: z.literal("model"),
    created: z.number().int(),
    owned_by: z.string(),
  })
  .catchall(z.json());
const embeddingInput = z.strictObject({
  model,
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(128)]),
  dimensions: z.int().positive().max(65536).optional(),
});
const embeddings = z.object({
  object: z.literal("list"),
  model: z.string(),
  data: z.array(
    z.object({
      object: z.literal("embedding"),
      index: z.int().nonnegative(),
      embedding: z.array(z.number()).min(1),
    }),
  ),
  usage: z.object({ prompt_tokens: z.int().nonnegative(), total_tokens: z.int().nonnegative() }),
});
const errors = [
  "openai-http-error",
  "openai-rate-limited",
  "openai-invalid-response",
  "openai-response-too-large",
];

async function request(context: ProviderContext, config: Options, path: string, body?: unknown) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: body === undefined ? "GET" : "POST",
      headers: [
        ["accept", "application/json"],
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ...(config.organization
          ? [["openai-organization", config.organization] as [string, string]]
          : []),
        ...(config.project ? [["openai-project", config.project] as [string, string]] : []),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    "OpenAI",
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  run(context: ProviderContext, input: z.output<I>, options: Options): Promise<unknown>;
}) {
  return defineOperation({
    name: `openai.${config.name}`,
    contractMajor: 1,
    description: `${config.description}. Fixed OpenAI API endpoint; JSON results up to 8 MiB. No automatic retries.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const value = await config.run(context, context.input, context.options);
      if (!config.output.safeParse(value).success)
        throw new ServiceError(
          502,
          "openai-invalid-response",
          "OpenAI returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}

export const openaiProvider: ProviderPackage = {
  id: "openai",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "models.list",
      description:
        "List models visible to this API credential; listing does not establish Responses compatibility",
      input: z.strictObject({}),
      output: z
        .object({ object: z.literal("list"), data: z.array(modelOutput) })
        .catchall(z.json()),
      example: {},
      run: (context, _, config) => request(context, config, "/models"),
    }),
    operation({
      name: "models.get",
      description: "Get one model's metadata, not its price or supported inference parameters",
      input: z.strictObject({ model }),
      output: modelOutput,
      example: { model: "gpt-5.3-codex" },
      run: (context, value, config) =>
        request(context, config, `/models/${encodeURIComponent(value.model)}`),
    }),
    operation({
      name: "embeddings.create",
      description:
        "Create indexed float embeddings for one text input or a batch of up to 128 texts and return token usage",
      input: embeddingInput,
      output: embeddings,
      example: {
        model: "text-embedding-3-small",
        input: ["Quarterly revenue", "Renewal forecast"],
        dimensions: 256,
      },
      async run(context, input, config) {
        const result = embeddings.safeParse(
          await request(context, config, "/embeddings", { ...input, encoding_format: "float" }),
        );
        const count = typeof input.input === "string" ? 1 : input.input.length;
        if (result.success) {
          const { data } = result.data;
          const dimensions = input.dimensions ?? data[0]?.embedding.length;
          if (
            data.length === count &&
            new Set(data.map((v) => v.index)).size === count &&
            data.every((v) => v.index < count && v.embedding.length === dimensions)
          )
            return result.data;
        }
        throw new ServiceError(
          502,
          "openai-invalid-response",
          "OpenAI returned an incomplete or inconsistent embedding result",
          { upstream: "may-have-been-sent" },
        );
      },
    }),
    operation({
      name: "responses.create",
      description:
        "Generate text or code with an explicitly selected model; preserves ordered output, usage, refusals and incomplete state; defaults to no response storage",
      input: z.strictObject({
        ...common,
        max_output_tokens: z.number().int().positive().optional(),
        temperature: z.number().min(0).max(2).optional(),
        top_p: z.number().min(0).max(1).optional(),
        store: z.boolean().default(false),
        metadata: z
          .record(z.string().max(64), z.string().max(512))
          .refine((value) => Object.keys(value).length <= 16)
          .optional(),
      }),
      output: response,
      example: {
        model: "gpt-5.3-codex",
        input: "Write a pure function that sums an array of numbers.",
        store: false,
      },
      run: (context, value, config) =>
        request(context, config, "/responses", {
          ...value,
          stream: false,
          background: false,
          tools: [],
          tool_choice: "none",
        }),
    }),
    operation({
      name: "responses.get",
      description:
        "Retrieve a provider-stored response by ID; store:false responses are unavailable for later retrieval",
      input: z.strictObject({ response_id: responseId }),
      output: response,
      example: { response_id: "resp_example" },
      run: (context, value, config) =>
        request(context, config, `/responses/${encodeURIComponent(value.response_id)}`),
    }),
    operation({
      name: "responses.input-tokens",
      description:
        "Count input tokens for an explicitly selected model without generating a response; output tokens and final cost are not predicted",
      input: z.strictObject(common),
      output: z
        .object({
          object: z.literal("response.input_tokens"),
          input_tokens: z.number().int().nonnegative(),
        })
        .catchall(z.json()),
      example: { model: "gpt-5.3-codex", input: "Review this function for clarity." },
      run: (context, value, config) =>
        request(context, config, "/responses/input_tokens", {
          ...value,
          tools: [],
          tool_choice: "none",
        }),
    }),
  ],
};
