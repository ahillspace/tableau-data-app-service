import { z } from "zod";
import { API_MAJOR, type ProviderPackage } from "../provider.ts";
import { batchOperations } from "./batches.ts";
import {
  common,
  embeddingBody,
  embeddingInput,
  generationBody,
  generationInput,
  model,
  responseId,
} from "./inputs.ts";
import { operation, request } from "./protocol.ts";
import { reportOperations } from "./reports.ts";
import { embeddings, response, validateEmbeddings } from "./results.ts";

const modelOutput = z
  .object({
    id: z.string(),
    object: z.literal("model"),
    created: z.number().int(),
    owned_by: z.string(),
  })
  .catchall(z.json());
export const openaiProvider: ProviderPackage = {
  id: "openai",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    ...batchOperations,
    ...reportOperations,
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
        const value = await request(context, config, "/embeddings", embeddingBody(input));
        return validateEmbeddings(
          value,
          typeof input.input === "string" ? 1 : input.input.length,
          input.dimensions,
          "OpenAI",
        );
      },
    }),
    operation({
      name: "responses.create",
      description:
        "Generate text or code with an explicitly selected model; preserves ordered output, usage, refusals and incomplete state; defaults to no response storage",
      input: generationInput,
      output: response,
      example: {
        model: "gpt-5.3-codex",
        input: "Write a pure function that sums an array of numbers.",
        store: false,
      },
      run: (context, value, config) =>
        request(context, config, "/responses", generationBody(value)),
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
