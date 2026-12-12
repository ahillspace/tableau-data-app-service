import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";
export const pineconeVersion = "2026-07";
const empty = z.strictObject({});
const indexName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,44}$/);
const vectorId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\x01-\x7f]+$/);
const vector = z.array(z.number()).min(1).max(20000);
const metadata = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
);
const dataOptions = z.strictObject({
  indexOrigin: z
    .string()
    .regex(/^https:\/\/(?!api\.pinecone\.io$)[a-z0-9][a-z0-9.-]*\.pinecone\.io$/),
  namespace: z
    .string()
    .max(512)
    .regex(/^[\x01-\x7f]*$/),
  dimension: z.int().min(1).max(20000),
});
const writeOptions = dataOptions.extend({ allowWrites: z.boolean().default(false) });
const record = z.object({
  id: z.string(),
  values: vector.optional(),
  metadata: metadata.optional(),
});
type VectorMap = Record<string, z.output<typeof record>>;
// Decode entries individually so every JSON key survives record projection.
const vectorMap = z
  .preprocess(
    (value) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value)
        : undefined,
    z.array(z.tuple([z.string(), record])),
  )
  .transform((entries) => Object.fromEntries(entries))
  .pipe(
    (z.unknown() as z.ZodType<VectorMap, VectorMap>).meta({
      type: "object",
      additionalProperties: z.toJSONSchema(z.record(z.string(), record)).additionalProperties,
    }),
  );
const index = z.object({
  name: z.string(),
  dimension: z.int().optional(),
  metric: z.string().optional(),
  vector_type: z.string().optional(),
  host: z.string().optional(),
  status: z.object({ ready: z.boolean().optional(), state: z.string().optional() }).optional(),
  spec: z.record(z.string(), z.json()).optional(),
});
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  host?(o: z.output<W>): string;
  path(i: z.output<I>, o: z.output<W>): string;
  body?(i: z.output<I>, o: z.output<W>): unknown;
  prepare?(i: z.output<I>, o: z.output<W>): void;
  project?(v: unknown, i: z.output<I>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: {
      authentication: ["static"],
      connection: true,
      ...(c.host ? {} : { apiHosts: ["https://api.pinecone.io"] }),
    },
    options: c.options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "invalid-input",
      "operation-disabled",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      c.prepare?.(context.input, context.options);
      const body = c.body ? JSON.stringify(c.body(context.input, context.options)) : undefined;
      if (body && Buffer.byteLength(body) > 2 * 1024 * 1024)
        throw new ServiceError(400, "invalid-input", "Pinecone request exceeds local 2 MiB bound", {
          upstream: "not-sent",
        });
      const v = await readProviderJson(
        await context.upstream.request({
          host: c.host ? c.host(context.options) : "https://api.pinecone.io",
          path: c.path(context.input, context.options),
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ["X-Pinecone-Api-Version", pineconeVersion],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body }),
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (!p.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Pinecone returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return p.data as z.input<O>;
    },
  });
}
function checkDimension(values: number[], dimension: number) {
  if (values.length !== dimension)
    throw new ServiceError(
      400,
      "invalid-input",
      "Vector dimension must match the operator-configured index dimension",
      { upstream: "not-sent" },
    );
}
const host = (o: z.output<typeof dataOptions>) => o.indexOrigin;
export const pineconeProvider: ProviderPackage = {
  id: "pinecone",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "pinecone.indexes.list",
      description:
        "List control-plane index metadata; returned hosts require explicit operator binding.",
      input: empty,
      options: empty,
      output: z.object({ indexes: z.array(index) }),
      example: {},
      path: () => "/indexes",
    }),
    operation({
      name: "pinecone.indexes.get",
      description: "Describe index readiness/dimension/metric without following its returned host.",
      input: z.strictObject({ name: indexName }),
      options: empty,
      output: index,
      example: { name: "reports" },
      path: (i) => `/indexes/${i.name}`,
    }),
    operation({
      name: "pinecone.namespaces.list",
      description:
        "List one namespace page on the configured index, not a namespace creation call.",
      input: z.strictObject({
        limit: z.int().min(1).max(100).default(50),
        paginationToken: z.string().max(16384).optional(),
      }),
      options: dataOptions,
      output: z.object({
        namespaces: z.array(
          z.object({
            name: z.string(),
            record_count: z.union([z.string(), z.number()]).optional(),
          }),
        ),
        pagination: z.object({ next: z.string().optional() }).optional(),
        total_count: z.int().optional(),
      }),
      example: { limit: 50 },
      host,
      path: (i) =>
        `/namespaces?${new URLSearchParams({ limit: String(i.limit), ...(i.paginationToken === undefined ? {} : { paginationToken: i.paginationToken }) })}`,
    }),
    operation({
      name: "pinecone.indexes.stats",
      description:
        "Read index/namespace counts and dimension; counts are not a read-after-write guarantee.",
      input: empty,
      options: dataOptions,
      output: z.object({
        dimension: z.int().optional(),
        namespaces: z.record(
          z.string(),
          z.object({ vectorCount: z.number().optional(), recordCount: z.number().optional() }),
        ),
        totalVectorCount: z.number().optional(),
        indexFullness: z.number().optional(),
      }),
      example: {},
      host,
      path: () => "/describe_index_stats",
      body: () => ({}),
    }),
    operation({
      name: "pinecone.vectors.query",
      description: "Search with an explicit dense embedding in one fixed namespace; no inference.",
      input: z.strictObject({
        values: vector,
        topK: z.int().min(1).max(100).default(10),
        filter: z.record(z.string(), z.json()).optional(),
        includeMetadata: z.boolean().default(true),
      }),
      options: dataOptions,
      output: z.object({
        matches: z.array(record.omit({ values: true }).extend({ score: z.number().optional() })),
        namespace: z.string().optional(),
        usage: z.record(z.string(), z.json()).optional(),
      }),
      example: { values: [0.1, 0.2], topK: 10 },
      host,
      path: () => "/query",
      prepare: (i, o) => checkDimension(i.values, o.dimension),
      body: (i, o) => ({
        namespace: o.namespace,
        vector: i.values,
        topK: i.topK,
        includeValues: false,
        includeMetadata: i.includeMetadata,
        ...(i.filter === undefined ? {} : { filter: i.filter }),
      }),
    }),
    operation({
      name: "pinecone.vectors.fetch",
      description:
        "Fetch explicit IDs and reconcile missing IDs without claiming immediate consistency.",
      input: z.strictObject({
        ids: z
          .array(vectorId)
          .min(1)
          .max(100)
          .refine((a) => new Set(a).size === a.length),
      }),
      options: dataOptions,
      output: z.object({
        vectors: vectorMap,
        namespace: z.string().optional(),
        usage: z.record(z.string(), z.json()).optional(),
        requestedIds: z.array(z.string()),
        missingIds: z.array(z.string()),
      }),
      example: { ids: ["report-1"] },
      host,
      path: (i, o) => {
        const p = new URLSearchParams({ namespace: o.namespace });
        for (const id of i.ids) p.append("ids", id);
        return `/vectors/fetch?${p}`;
      },
      project: (v, i) => {
        const p = z
          .object({
            vectors: vectorMap,
            namespace: z.string().optional(),
            usage: z.record(z.string(), z.json()).optional(),
          })
          .safeParse(v);
        if (
          !p.success ||
          Object.entries(p.data.vectors).some(([k, v]) => !i.ids.includes(k) || v.id !== k)
        )
          return null;
        return {
          ...p.data,
          requestedIds: i.ids,
          missingIds: i.ids.filter((id) => !Object.hasOwn(p.data.vectors, id)),
        };
      },
    }),
    operation({
      name: "pinecone.vectors.upsert",
      description:
        "Opt-in dense-vector upsert with caller IDs and count acknowledgement; no automatic retry or verification fanout.",
      input: z.strictObject({
        vectors: z
          .array(z.strictObject({ id: vectorId, values: vector, metadata: metadata.optional() }))
          .min(1)
          .max(100)
          .refine((a) => new Set(a.map((v) => v.id)).size === a.length),
      }),
      options: writeOptions,
      output: z.strictObject({
        outcome: z.enum(["acknowledged", "count-mismatch"]),
        submittedIds: z.array(z.string()),
        upsertedCount: z.int().nonnegative(),
      }),
      example: { vectors: [{ id: "report-1", values: [0.1, 0.2] }] },
      host,
      path: () => "/vectors/upsert",
      prepare: (i, o) => {
        if (!o.allowWrites)
          throw new ServiceError(
            409,
            "operation-disabled",
            "Pinecone vector writes require operator allowWrites",
            { upstream: "not-sent" },
          );
        for (const v of i.vectors) checkDimension(v.values, o.dimension);
      },
      body: (i, o) => ({ namespace: o.namespace, vectors: i.vectors }),
      project: (v, i) => {
        const p = z.object({ upsertedCount: z.int().nonnegative() }).safeParse(v);
        return p.success
          ? {
              outcome:
                p.data.upsertedCount === i.vectors.length ? "acknowledged" : "count-mismatch",
              submittedIds: i.vectors.map((v) => v.id),
              upsertedCount: p.data.upsertedCount,
            }
          : null;
      },
    }),
  ],
};
