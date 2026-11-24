import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.cohere.com";
const model = z
  .string()
  .min(1)
  .max(150)
  .regex(/^[A-Za-z0-9_.:-]+$/);
const meta = z.object({
  api_version: z
    .object({
      version: z.string(),
      is_deprecated: z.boolean().optional(),
      is_experimental: z.boolean().optional(),
    })
    .optional(),
  billed_units: z.record(z.string(), z.number().nonnegative()).optional(),
  tokens: z.record(z.string(), z.number().nonnegative()).optional(),
  cached_tokens: z.number().nonnegative().optional(),
  warnings: z.array(z.string()).optional(),
});
const texts = z
  .array(z.string().min(1).max(20000))
  .min(1)
  .max(96)
  .refine((v) => v.reduce((n, s) => n + s.length, 0) <= 100000);
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Cohere vector/index/usage response",
    { upstream: "may-have-been-sent" },
  );
}
async function request(ctx: import("../provider.ts").ProviderContext, path: string, body: unknown) {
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
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
  apiHosts: [host],
};
export const cohereProvider: ProviderPackage = {
  id: "cohere",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "cohere.embeddings.create",
      contractMajor: 1,
      description:
        "Embed bounded caller text with operator-selected model/dimensions, float vectors, no silent truncation and separate token/billed-unit metadata.",
      requirements,
      options: z.strictObject({
        model,
        dimensions: z.int().min(1).max(4096),
        requestOutputDimension: z.boolean().default(false),
      }),
      input: z.strictObject({
        texts,
        inputType: z.enum(["search_document", "search_query", "classification", "clustering"]),
      }),
      output: z.object({
        requestedModel: z.string(),
        id: z.string(),
        embeddings: z.object({
          float: z.array(z.array(z.number().finite()).min(1).max(4096)).max(96),
        }),
        meta: meta.optional(),
      }),
      example: { texts: ["Quarterly revenue increased."], inputType: "search_document" },
      async run(ctx) {
        const raw = await request(ctx, "/v2/embed", {
          model: ctx.options.model,
          texts: ctx.input.texts,
          input_type: ctx.input.inputType,
          embedding_types: ["float"],
          truncate: "NONE",
          ...(ctx.options.requestOutputDimension
            ? { output_dimension: ctx.options.dimensions }
            : {}),
        });
        const p = z
          .object({
            id: z.string(),
            embeddings: z.object({
              float: z.array(z.array(z.number().finite()).min(1).max(4096)).max(96),
            }),
            meta: meta.optional(),
          })
          .safeParse(raw);
        if (
          !p.success ||
          p.data.embeddings.float.length !== ctx.input.texts.length ||
          p.data.embeddings.float.some((v) => v.length !== ctx.options.dimensions)
        )
          throw invalid();
        return { ...p.data, requestedModel: ctx.options.model };
      },
    }),
    defineOperation({
      name: "cohere.documents.rerank",
      contractMajor: 1,
      description:
        "Rerank bounded supplied documents by query, retaining source indexes/scores and billed search units; no retrieval or document execution.",
      requirements,
      options: z.strictObject({ model, maxTokensPerDoc: z.int().min(1).max(4096) }),
      input: z
        .strictObject({
          query: z.string().min(1).max(8000),
          documents: z
            .array(z.string().min(1).max(20000))
            .min(1)
            .max(100)
            .refine((v) => v.reduce((n, s) => n + s.length, 0) <= 100000),
          topN: z.int().min(1).max(100).default(1),
        })
        .refine((i) => i.topN <= i.documents.length),
      output: z.object({
        requestedModel: z.string(),
        id: z.string().optional(),
        results: z
          .array(
            z.object({ index: z.int().nonnegative(), relevance_score: z.number().min(0).max(1) }),
          )
          .max(100),
        meta: meta.optional(),
      }),
      example: { query: "revenue", documents: ["Revenue increased.", "Headcount fell."], topN: 2 },
      async run(ctx) {
        const raw = await request(ctx, "/v2/rerank", {
          model: ctx.options.model,
          query: ctx.input.query,
          documents: ctx.input.documents,
          top_n: ctx.input.topN,
          max_tokens_per_doc: ctx.options.maxTokensPerDoc,
        });
        const p = z
          .object({
            id: z.string().optional(),
            results: z
              .array(
                z.object({
                  index: z.int().nonnegative(),
                  relevance_score: z.number().min(0).max(1),
                }),
              )
              .max(100),
            meta: meta.optional(),
          })
          .safeParse(raw);
        if (
          !p.success ||
          p.data.results.length !== ctx.input.topN ||
          new Set(p.data.results.map((r) => r.index)).size !== p.data.results.length ||
          p.data.results.some((r) => r.index >= ctx.input.documents.length)
        )
          throw invalid();
        return { ...p.data, requestedModel: ctx.options.model };
      },
    }),
  ],
};
