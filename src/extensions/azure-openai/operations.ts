import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { embeddingInput, generationInput } from "../openai/inputs.ts";
import { embeddings, response, validateEmbeddings } from "../openai/results.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const binding = z.strictObject({
  resourceName: z
    .string()
    .max(63)
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
  deployment: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_.-]+$/),
});
const requirements = {
  authentication: ["static", "client_credentials"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
const errors = [
  "azure-openai-http-error",
  "azure-openai-rate-limited",
  "azure-openai-response-too-large",
  "azure-openai-invalid-response",
];
async function post(
  context: ProviderContext,
  config: z.output<typeof binding>,
  path: string,
  body: Record<string, unknown>,
) {
  return readProviderJson(
    await context.upstream.request({
      host: `https://${config.resourceName}.openai.azure.com/openai/v1`,
      path,
      method: "POST",
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json"],
      ],
      body: JSON.stringify({ ...body, model: config.deployment }),
    }),
    "Azure-OpenAI",
  );
}
export const azureOpenaiProvider: ProviderPackage = {
  id: "azure-openai",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "azure-openai.responses.create",
      contractMajor: 1,
      description:
        "Generate text, code or structured output on one Azure OpenAI deployment. Returns ordered response items, stop status and usage. One non-streaming request with storage disabled.",
      requirements,
      errors,
      options: binding.extend({ maxOutputTokens: z.int().min(16).max(65536).default(2048) }),
      input: generationInput
        .pick({ input: true, instructions: true, text: true })
        .extend({ max_output_tokens: z.int().min(16).max(65536).optional() }),
      output: response,
      example: {
        input: "Explain the largest change in this revenue table.",
        max_output_tokens: 256,
      },
      async run(context) {
        const limit = context.input.max_output_tokens ?? context.options.maxOutputTokens;
        if (limit > context.options.maxOutputTokens)
          throw new ServiceError(
            400,
            "invalid-request",
            "The requested output exceeds this deployment binding's token limit",
            { upstream: "not-sent" },
          );
        const raw = await post(context, context.options, "/responses", {
          ...context.input,
          max_output_tokens: limit,
          store: false,
          stream: false,
        });
        const result = response.safeParse(raw);
        if (!result.success)
          throw new ServiceError(
            502,
            "azure-openai-invalid-response",
            "Azure OpenAI returned an unexpected Responses envelope",
            { upstream: "may-have-been-sent" },
          );
        return result.data;
      },
    }),
    defineOperation({
      name: "azure-openai.embeddings.create",
      contractMajor: 1,
      description:
        "Generate indexed float embeddings from up to 128 texts using one configured Azure deployment. Requires a result for every input with consistent vector dimensions.",
      requirements,
      errors,
      options: binding,
      input: embeddingInput.omit({ model: true }),
      output: embeddings,
      example: { input: ["Quarterly revenue", "Renewal forecast"] },
      async run(context) {
        const { input, dimensions } = context.input;
        const raw = await post(context, context.options, "/embeddings", {
          ...context.input,
          encoding_format: "float",
        });
        return validateEmbeddings(
          raw,
          typeof input === "string" ? 1 : input.length,
          dimensions,
          "Azure-OpenAI",
        );
      },
    }),
  ],
};
