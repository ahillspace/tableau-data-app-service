import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://generativelanguage.googleapis.com/v1beta";
const empty = z.strictObject({});
const model = z.string().regex(/^models\/[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
const object = z.record(z.string(), z.json());
const text = z.strictObject({ text: z.string().min(1) });
const contents = z
  .array(z.strictObject({ role: z.enum(["user", "model"]), parts: z.array(text).min(1) }))
  .min(1);
const common = { model, contents, system: z.string().optional(), jsonSchema: object.optional() };
const modelInfo = z
  .object({
    name: z.string(),
    displayName: z.string().optional(),
    baseModelId: z.string().optional(),
    version: z.string().optional(),
    inputTokenLimit: z.int().optional(),
    outputTokenLimit: z.int().optional(),
    supportedGenerationMethods: z.array(z.string()).optional(),
  })
  .catchall(z.json());
const candidate = z
  .object({
    index: z.int().optional(),
    content: z
      .object({ role: z.string().optional(), parts: z.array(object).default([]) })
      .optional(),
    finishReason: z.string().optional(),
    safetyRatings: z.array(object).optional(),
  })
  .catchall(z.json());
const generation = z
  .object({
    candidates: z.array(candidate).optional(),
    promptFeedback: object.optional(),
    usageMetadata: object.optional(),
    modelVersion: z.string().optional(),
    responseId: z.string().optional(),
  })
  .catchall(z.json())
  .refine(
    (value) =>
      value.candidates !== undefined ||
      value.promptFeedback !== undefined ||
      value.usageMetadata !== undefined ||
      value.modelVersion !== undefined ||
      value.responseId !== undefined,
  );
const generationOutput = z.strictObject({
  outcome: z.enum(["complete", "incomplete", "blocked", "no-candidates", "action-blocked"]),
  blockedPartCount: z.int().nonnegative(),
  response: generation,
});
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
    "Gemini returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function format(jsonSchema: Record<string, z.JSONType> | undefined) {
  return {
    text: jsonSchema
      ? { mimeType: "APPLICATION_JSON", schema: jsonSchema }
      : { mimeType: "TEXT_PLAIN" },
  };
}
function generationBody(input: z.output<z.ZodObject<typeof common>>) {
  return {
    contents: input.contents,
    ...(input.system === undefined
      ? {}
      : { systemInstruction: { parts: [{ text: input.system }] } }),
    generationConfig: { responseFormat: format(input.jsonSchema) },
  };
}
function projectGeneration(raw: unknown, expectedCandidates: number) {
  const parsed = generation.safeParse(raw);
  if (!parsed.success) throw invalid();
  let blockedPartCount = 0;
  const response = {
    ...parsed.data,
    ...(parsed.data.candidates
      ? {
          candidates: parsed.data.candidates.map((item) => ({
            ...item,
            ...(item.content
              ? {
                  content: {
                    ...item.content,
                    parts: item.content.parts.map((part) => {
                      const kinds = [
                        "functionCall",
                        "functionResponse",
                        "executableCode",
                        "codeExecutionResult",
                        "toolCall",
                        "toolResponse",
                      ].filter((key) => key in part);
                      if (!kinds.length) return part;
                      blockedPartCount++;
                      return { blockedExecutablePart: true, blockedKinds: kinds };
                    }),
                  },
                }
              : {}),
          })),
        }
      : {}),
  };
  const candidates = response.candidates ?? [];
  const blockReason = response.promptFeedback?.blockReason;
  const blockedReasons = new Set([
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
  ]);
  const blocked =
    (typeof blockReason === "string" && blockReason !== "BLOCK_REASON_UNSPECIFIED") ||
    (candidates.length > 0 &&
      candidates.every((item) => item.finishReason && blockedReasons.has(item.finishReason)));
  const complete =
    candidates.length === expectedCandidates &&
    candidates.every(
      (item) =>
        item.finishReason === "STOP" &&
        item.content?.parts.some(
          (part) => typeof part.text === "string" && part.text.length > 0 && part.thought !== true,
        ),
    );
  const outcome = blockedPartCount
    ? ("action-blocked" as const)
    : blocked
      ? ("blocked" as const)
      : !candidates.length
        ? ("no-candidates" as const)
        : complete
          ? ("complete" as const)
          : ("incomplete" as const);
  return { outcome, blockedPartCount, response };
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(input: z.output<I>): string;
  body?(input: z.output<I>): unknown;
  project?(value: unknown, input: z.output<I>): unknown;
}) {
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options: empty,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const body = config.body?.(context.input);
      const response = await context.upstream.request({
        host,
        path: config.path(context.input),
        method: body === undefined ? "GET" : "POST",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await readProviderJson(response);
      const parsed = config.output.safeParse(
        config.project ? config.project(raw, context.input) : raw,
      );
      if (!parsed.success) throw invalid();
      return parsed.data as z.input<O>;
    },
  });
}
const embedInput = z
  .strictObject({
    model,
    text: z.string().min(1).max(100000),
    taskType: z.enum([
      "RETRIEVAL_QUERY",
      "RETRIEVAL_DOCUMENT",
      "SEMANTIC_SIMILARITY",
      "CLASSIFICATION",
      "CLUSTERING",
      "QUESTION_ANSWERING",
      "FACT_VERIFICATION",
      "CODE_RETRIEVAL_QUERY",
    ]),
    title: z.string().max(1024).optional(),
    outputDimensionality: z.int().min(1).max(4096).optional(),
  })
  .refine(
    (input) => input.title === undefined || input.taskType === "RETRIEVAL_DOCUMENT",
    "title is only supported for RETRIEVAL_DOCUMENT",
  );
export const geminiProvider: ProviderPackage = {
  id: "gemini",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "gemini.models.list",
      description: "List one model-discovery page without choosing a default model",
      input: z.strictObject({
        pageSize: z.int().min(1).max(1000).default(50),
        pageToken: z.string().min(1).max(16384).optional(),
      }),
      output: z.object({
        models: z.array(modelInfo),
        nextPageToken: z.string().optional(),
      }),
      example: { pageSize: 50 },
      path: (input) => {
        const params = new URLSearchParams({ pageSize: String(input.pageSize) });
        if (input.pageToken !== undefined) params.set("pageToken", input.pageToken);
        return `/models?${params}`;
      },
    }),
    operation({
      name: "gemini.models.get",
      description: "Inspect one explicitly selected model's methods and token metadata",
      input: z.strictObject({ model }),
      output: modelInfo,
      example: { model: "models/CHOOSE_A_MODEL_FROM_DISCOVERY" },
      path: (input) => `/${input.model}`,
    }),
    operation({
      name: "gemini.tokens.count",
      description:
        "Count the complete text generation request including system/schema settings without generating content",
      input: z.strictObject(common),
      output: z.object({ totalTokens: z.int().nonnegative() }).catchall(z.json()),
      example: {
        model: "models/CHOOSE_A_MODEL_FROM_DISCOVERY",
        contents: [{ role: "user", parts: [{ text: "Summarize the report." }] }],
      },
      path: (input) => `/${input.model}:countTokens`,
      body: (input) => ({
        generateContentRequest: { model: input.model, ...generationBody(input) },
      }),
    }),
    operation({
      name: "gemini.content.generate",
      description:
        "Generate ordered text/JSON candidates with explicit completion/safety outcomes; block executable parts and never run tools",
      input: z.strictObject({
        ...common,
        maxOutputTokens: z.int().positive(),
        candidateCount: z.int().min(1).max(4).default(1),
      }),
      output: generationOutput,
      example: {
        model: "models/CHOOSE_A_MODEL_FROM_DISCOVERY",
        maxOutputTokens: 256,
        contents: [{ role: "user", parts: [{ text: "Summarize the report." }] }],
      },
      path: (input) => `/${input.model}:generateContent`,
      body: (input) => {
        const body = generationBody(input);
        return {
          ...body,
          generationConfig: {
            ...body.generationConfig,
            maxOutputTokens: input.maxOutputTokens,
            candidateCount: input.candidateCount,
          },
        };
      },
      project: (value, input) => projectGeneration(value, input.candidateCount),
    }),
    operation({
      name: "gemini.content.embed",
      description:
        "Embed one text with an explicit retrieval/classification task and no silent input truncation",
      input: embedInput,
      output: z.object({
        embedding: z.object({
          values: z.array(z.number()).min(1),
          shape: z.array(z.int()).optional(),
        }),
        usageMetadata: object.optional(),
      }),
      example: {
        model: "models/CHOOSE_AN_EMBEDDING_MODEL_FROM_DISCOVERY",
        text: "Revenue increased in the North region.",
        taskType: "RETRIEVAL_DOCUMENT",
        title: "Weekly revenue report",
      },
      path: (input) => `/${input.model}:embedContent`,
      body: (input) => ({
        model: input.model,
        content: { parts: [{ text: input.text }] },
        embedContentConfig: {
          taskType: input.taskType,
          autoTruncate: false,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.outputDimensionality === undefined
            ? {}
            : { outputDimensionality: input.outputDimensionality }),
        },
      }),
    }),
  ],
};
