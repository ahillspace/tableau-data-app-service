import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonLines } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

import { reportBounds, reportExample, reportMessages } from "./reports.ts";

const host = "https://api.anthropic.com";
export const anthropicVersion = "2026-10-21";
const options = z.strictObject({
  allowedModels: z
    .array(z.string().min(1).max(256))
    .min(1)
    .max(50)
    .optional()
    .describe(
      "Allowed model IDs for text generation, text token counting and every submitted batch row when configured; required for report operations.",
    ),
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
  output_config: z
    .strictObject({
      format: z.strictObject({
        type: z.literal("json_schema"),
        schema: z.record(z.string(), z.json()),
      }),
    })
    .optional(),
};
const generateInput = z.strictObject({
  ...conversation,
  max_tokens: z.int().positive(),
  stop_sequences: z.array(z.string()).max(100).optional(),
});
const batchId = z.string().regex(/^msgbatch_[A-Za-z0-9_-]{1,128}$/);
const customId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const count = z.int().nonnegative();
const batch = z.object({
  id: batchId,
  type: z.literal("message_batch"),
  processing_status: z.enum(["in_progress", "canceling", "ended"]),
  request_counts: z.object({
    processing: count,
    succeeded: count,
    errored: count,
    canceled: count,
    expired: count,
  }),
  created_at: z.string(),
  expires_at: z.string(),
  ended_at: z.string().nullable(),
  archived_at: z.string().nullable().optional(),
  cancel_initiated_at: z.string().nullable(),
});
const selectBatch = z.strictObject({ batchId });
const batchPath = "/v1/messages/batches";
const exampleBatch = { batchId: "msgbatch_example" };
const maxBatchRows = 1000;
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
  "anthropic-model-not-allowed",
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];

function approveModel(model: string, allowed?: string[]) {
  if (!allowed?.includes(model))
    throw new ServiceError(
      403,
      "anthropic-model-not-allowed",
      "The operator has not approved this model for this operation",
      { upstream: "not-sent" },
    );
}

async function request(
  context: ProviderContext,
  workspaceId: string | undefined,
  path: string,
  body?: unknown,
) {
  return readProviderJson(await rawRequest(context, workspaceId, path, body));
}

function rawRequest(
  context: ProviderContext,
  workspaceId: string | undefined,
  path: string,
  body?: unknown,
  accept = "application/json",
) {
  return context.upstream.request({
    host,
    path,
    method: body === undefined ? "GET" : "POST",
    headers: [
      ["accept", accept],
      ["anthropic-version", anthropicVersion],
      ...(workspaceId ? [["anthropic-workspace-id", workspaceId] as [string, string]] : []),
      ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
    ],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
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
    allowedModels?: string[],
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
      const value = await config.run(
        context,
        context.input,
        context.options.workspaceId,
        context.options.allowedModels,
      );
      const parsed = config.output.safeParse(value);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Claude API returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data as z.input<O>;
    },
  });
}

export const anthropicProvider: ProviderPackage = {
  id: "anthropic",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "anthropic.messages.analyze-report",
      description:
        "Analyze bounded inline PNG/JPEG/PDF reports using an operator-approved Claude model; no external sources or tools",
      input: generateInput
        .extend({ messages: reportMessages, max_tokens: z.int().min(1).max(8192).default(2048) })
        .superRefine(reportBounds),
      output: message,
      example: reportExample,
      run(context, input, workspaceId, allowedModels) {
        approveModel(input.model, allowedModels);
        return request(context, workspaceId, "/v1/messages", { ...input, stream: false });
      },
    }),
    operation({
      name: "anthropic.messages.count-report-tokens",
      description:
        "Count tokens for the same bounded native report inputs without generating a message",
      input: z
        .strictObject({ ...conversation, messages: reportMessages })
        .superRefine(reportBounds),
      output: z.object({ input_tokens: z.int().nonnegative() }).catchall(z.json()),
      example: reportExample,
      run(context, input, workspaceId, allowedModels) {
        approveModel(input.model, allowedModels);
        return request(context, workspaceId, "/v1/messages/count_tokens", input);
      },
    }),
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
      input: generateInput,
      output: message,
      example: {
        model: "CHOOSE_A_MODEL_ID_FROM_DISCOVERY",
        max_tokens: 256,
        messages: [{ role: "user", content: "Summarize this report." }],
      },
      run(context, input, workspaceId, allowedModels) {
        if (allowedModels) approveModel(input.model, allowedModels);
        return request(context, workspaceId, "/v1/messages", { ...input, stream: false });
      },
    }),
    operation({
      name: "anthropic.batches.create",
      description:
        "Submit one batch of up to 1,000 independently identified text or structured-output requests.",
      input: z.strictObject({
        requests: z
          .array(z.strictObject({ custom_id: customId, params: generateInput }))
          .min(1)
          .max(maxBatchRows)
          .refine(
            (rows) => new Set(rows.map((r) => r.custom_id)).size === rows.length,
            "Custom IDs must be unique within a batch",
          ),
      }),
      output: batch,
      example: {
        requests: [
          {
            custom_id: "report_1",
            params: {
              model: "CHOOSE_A_MODEL_ID_FROM_DISCOVERY",
              max_tokens: 100,
              messages: [{ role: "user", content: "Summarize the report." }],
            },
          },
        ],
      },
      run(c, input, w, allowedModels) {
        if (allowedModels)
          for (const row of input.requests) approveModel(row.params.model, allowedModels);
        return request(c, w, batchPath, input);
      },
    }),
    operation({
      name: "anthropic.batches.get",
      description: "Get the current batch state, per-outcome counts and expiry timestamps.",
      input: selectBatch,
      output: batch,
      example: exampleBatch,
      run: (c, { batchId }, w) => request(c, w, batchPath + "/" + batchId),
    }),
    operation({
      name: "anthropic.batches.list",
      description: "List a workspace page of batch IDs, timestamps and completion counts.",
      input: z
        .strictObject({
          after_id: batchId.optional(),
          before_id: batchId.optional(),
          limit: z.int().min(1).max(100).default(20),
        })
        .refine((x) => !(x.after_id && x.before_id), "Choose one direction"),
      output: z.object({
        data: z.array(batch),
        has_more: z.boolean(),
        first_id: batchId.nullable(),
        last_id: batchId.nullable(),
      }),
      example: { limit: 20 },
      run: (c, input, w) => {
        const query = new URLSearchParams({ limit: String(input.limit) });
        if (input.after_id) query.set("after_id", input.after_id);
        if (input.before_id) query.set("before_id", input.before_id);
        return request(c, w, batchPath + "?" + query);
      },
    }),
    operation({
      name: "anthropic.batches.cancel",
      description:
        "Request cancellation of one submitted batch and return its confirmed processing state.",
      input: selectBatch,
      output: batch,
      example: exampleBatch,
      run: (c, { batchId }, w) => request(c, w, batchPath + "/" + batchId + "/cancel", {}),
    }),
    operation({
      name: "anthropic.batches.results",
      description:
        "Read up to 1,000 completed batch outcomes keyed by custom ID in provider delivery order.",
      input: selectBatch,
      output: z
        .array(
          z.object({
            custom_id: customId,
            result: z.discriminatedUnion("type", [
              z.object({ type: z.literal("succeeded"), message }),
              z.object({
                type: z.literal("errored"),
                error: z.object({
                  type: z.literal("error"),
                  error: z.object({ type: z.string() }),
                }),
              }),
              z.object({ type: z.literal("canceled") }),
              z.object({ type: z.literal("expired") }),
            ]),
          }),
        )
        .refine(
          (rows) => new Set(rows.map((r) => r.custom_id)).size === rows.length,
          "Expected unique result IDs",
        ),
      example: exampleBatch,
      run: async (c, { batchId }, w) =>
        readProviderJsonLines(
          await rawRequest(
            c,
            w,
            batchPath + "/" + batchId + "/results",
            undefined,
            "application/x-jsonl",
          ),
          maxBatchRows,
        ),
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
      run(context, input, workspaceId, allowedModels) {
        if (allowedModels) approveModel(input.model, allowedModels);
        return request(context, workspaceId, "/v1/messages/count_tokens", input);
      },
    }),
  ],
};
