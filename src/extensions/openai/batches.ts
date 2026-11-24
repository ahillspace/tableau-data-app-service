import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonLines } from "../http-json.ts";
import { embeddingBody, embeddingInput, generationBody, generationInput } from "./inputs.ts";
import { operation, rawRequest, request } from "./protocol.ts";

const batchId = z
  .string()
  .regex(/^batch_[A-Za-z0-9_-]+$/)
  .max(255);
const fileId = z
  .string()
  .regex(/^file[-_][A-Za-z0-9_-]+$/)
  .max(255);
const idInput = z.strictObject({ batch_id: batchId });
const endpoints = z.enum(["/v1/responses", "/v1/embeddings"]);
const rowId = z.string().min(1).max(128);
const upload = z
  .discriminatedUnion("endpoint", [
    z.strictObject({
      endpoint: z.literal("/v1/responses"),
      requests: z
        .array(z.strictObject({ custom_id: rowId, body: generationInput }))
        .min(1)
        .max(256),
    }),
    z.strictObject({
      endpoint: z.literal("/v1/embeddings"),
      requests: z
        .array(z.strictObject({ custom_id: rowId, body: embeddingInput }))
        .min(1)
        .max(256),
    }),
  ])
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    const model = value.requests[0]?.body.model;
    for (const [i, item] of value.requests.entries()) {
      if (ids.has(item.custom_id))
        ctx.addIssue({
          code: "custom",
          path: ["requests", i, "custom_id"],
          message: "Duplicate custom_id",
        });
      if (item.body.model !== model)
        ctx.addIssue({
          code: "custom",
          path: ["requests", i, "body", "model"],
          message: "Use one model per batch file",
        });
      ids.add(item.custom_id);
    }
  });
const batch = z
  .object({
    object: z.literal("batch"),
    id: batchId,
    status: z.enum([
      "validating",
      "failed",
      "in_progress",
      "finalizing",
      "completed",
      "expired",
      "cancelling",
      "cancelled",
    ]),
    endpoint: z.string(),
    completion_window: z.string(),
    input_file_id: fileId,
    created_at: z.int(),
    output_file_id: fileId.nullish(),
    error_file_id: fileId.nullish(),
    request_counts: z
      .object({
        total: z.int().nonnegative(),
        completed: z.int().nonnegative(),
        failed: z.int().nonnegative(),
      })
      .nullish(),
  })
  .catchall(z.json());
function checkedBatch(raw: unknown, expectedId: string) {
  const parsed = batch.safeParse(raw);
  if (!parsed.success || parsed.data.id !== expectedId)
    throw new ServiceError(
      502,
      "openai-invalid-response",
      "OpenAI returned an unexpected batch identity or state",
      { upstream: "may-have-been-sent" },
    );
  return parsed.data;
}
const file = z
  .object({
    id: fileId,
    object: z.literal("file"),
    purpose: z.literal("batch"),
    bytes: z.int().nonnegative(),
    filename: z.string(),
    created_at: z.int(),
  })
  .catchall(z.json());
const resultRow = z
  .object({
    id: z.string(),
    custom_id: z.string(),
    response: z
      .object({
        status_code: z.int(),
        request_id: z.string().nullish(),
        body: z.json(),
      })
      .catchall(z.json())
      .nullable(),
    error: z.json().nullable(),
  })
  .catchall(z.json());

export const batchOperations = [
  operation({
    name: "batches.upload-input",
    description:
      "Upload up to 256 tagged Responses or embedding requests for one model as a batch-purpose JSONL file",
    input: upload,
    output: file,
    errors: ["openai-batch-input-too-large"],
    example: {
      endpoint: "/v1/responses",
      requests: [
        { custom_id: "row-1", body: { model: "gpt-5.3-codex", input: "Summarize this change." } },
      ],
    },
    async run(ctx, input, options) {
      const url = input.endpoint;
      const rows =
        input.endpoint === "/v1/responses"
          ? input.requests.map(({ custom_id, body }) => ({
              custom_id,
              method: "POST",
              url,
              body: generationBody(body),
            }))
          : input.requests.map(({ custom_id, body }) => ({
              custom_id,
              method: "POST",
              url,
              body: embeddingBody(body),
            }));
      const bytes = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
      if (Buffer.byteLength(bytes) > 2 * 1024 * 1024)
        throw new ServiceError(
          413,
          "openai-batch-input-too-large",
          "Batch input exceeds the 2 MiB encoded file limit",
          { upstream: "not-sent" },
        );
      const form = new FormData();
      form.set("purpose", "batch");
      form.set("file", new Blob([bytes], { type: "application/jsonl" }), "batch-input.jsonl");
      const encoded = new Response(form);
      return readProviderJson(
        await rawRequest(ctx, options, "/files", {
          method: "POST",
          contentType: encoded.headers.get("content-type")!,
          body: Buffer.from(await encoded.arrayBuffer()),
        }),
        "OpenAI",
      );
    },
  }),
  operation({
    name: "batches.create",
    description:
      "Submit an existing batch-purpose input file for billable asynchronous Responses or embedding inference",
    input: z.strictObject({ input_file_id: fileId, endpoint: endpoints }),
    output: batch,
    example: { input_file_id: "file-example", endpoint: "/v1/responses" },
    run: (ctx, value, options) =>
      request(ctx, options, "/batches", { ...value, completion_window: "24h" }),
  }),
  operation({
    name: "batches.list",
    description: "List one cursor page of project batches and their native states and counts",
    input: z.strictObject({
      limit: z.int().min(1).max(100).default(20),
      after: batchId.optional(),
    }),
    output: z.object({
      object: z.literal("list"),
      data: z.array(batch),
      first_id: batchId.nullable(),
      last_id: batchId.nullable(),
      has_more: z.boolean(),
    }),
    example: { limit: 20 },
    run(ctx, { limit, after }, options) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (after) query.set("after", after);
      return request(ctx, options, "/batches?" + query);
    },
  }),
  operation({
    name: "batches.get",
    description:
      "Retrieve one batch with native lifecycle timestamps, row counts, errors and result file IDs",
    input: idInput,
    output: batch,
    example: { batch_id: "batch_example" },
    async run(ctx, { batch_id }, options) {
      return checkedBatch(await request(ctx, options, "/batches/" + batch_id), batch_id);
    },
  }),
  operation({
    name: "batches.cancel",
    description:
      "Request cancellation once; already completed requests can still produce results and charges",
    input: idInput,
    output: batch,
    example: { batch_id: "batch_example" },
    async run(ctx, { batch_id }, options) {
      const raw = await rawRequest(ctx, options, "/batches/" + batch_id + "/cancel", {
        method: "POST",
      });
      return checkedBatch(await readProviderJson(raw, "OpenAI"), batch_id);
    },
  }),
  operation({
    name: "batches.results",
    description:
      "Resolve a batch's output or error file and return up to 1,000 complete JSONL rows keyed by custom_id",
    input: z.strictObject({ batch_id: batchId, kind: z.enum(["output", "error"]) }),
    output: z.object({
      batch_id: batchId,
      status: batch.shape.status,
      file_id: fileId.nullable(),
      rows: z.array(resultRow),
    }),
    example: { batch_id: "batch_example", kind: "output" },
    async run(ctx, { batch_id, kind }, options) {
      const state = checkedBatch(await request(ctx, options, "/batches/" + batch_id), batch_id);
      const file_id = (kind === "output" ? state.output_file_id : state.error_file_id) ?? null;
      const rows = file_id
        ? await readProviderJsonLines(
            await rawRequest(ctx, options, "/files/" + file_id + "/content", {
              accept: "application/octet-stream",
            }),
            1000,
            "OpenAI",
          )
        : [];
      return { batch_id, status: state.status, file_id, rows };
    },
  }),
];
