import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const clusterOrigin = z
  .string()
  .regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/);
const base = z.strictObject({ clusterOrigin });
const collection = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/);
const options = base.extend({
  collection,
  dimension: z.int().min(1).max(20000),
  vectorName: z.string().min(1).max(100).optional(),
});
const writeOptions = options.extend({ allowWrites: z.boolean().default(false) });
const empty = z.strictObject({});
const pointId = z.union([z.int().min(0).max(Number.MAX_SAFE_INTEGER), z.uuid()]);
const pointIdentity = (id: number | string) => (typeof id === "string" ? id.toLowerCase() : id);
const values = z.array(z.number()).min(1).max(20000);
const payload = z.record(z.string(), z.json());
const point = z.object({
  id: pointId,
  payload: payload.nullish(),
  vector: z.union([values, z.record(z.string(), values)]).optional(),
});
const usage = z.record(z.string(), z.json());
const parameters = z.object({
  size: z.int().positive(),
  distance: z.string(),
  on_disk: z.boolean().optional(),
});
const vectorsConfig = z.union([parameters, z.record(z.string(), parameters)]);
const filter = z.record(z.string(), z.json());
function envelope<T extends z.ZodType>(result: T) {
  return z.object({
    result,
    status: z.literal("ok"),
    time: z.number().optional(),
    usage: usage.optional(),
  });
}
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  method?: string;
  path(i: z.output<I>, o: z.output<W>): string;
  body?(i: z.output<I>, o: z.output<W>): unknown;
  prepare?(i: z.output<I>, o: z.output<W>): void;
  project?(v: unknown, i: z.output<I>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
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
        throw new ServiceError(400, "invalid-input", "Qdrant request exceeds local 2 MiB bound", {
          upstream: "not-sent",
        });
      const v = await readProviderJson(
        await context.upstream.request({
          host: (context.options as { clusterOrigin: string }).clusterOrigin,
          path: c.path(context.input, context.options),
          method: c.method ?? (body === undefined ? "GET" : "POST"),
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(body === undefined ? {} : { body }),
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (!p.success) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Qdrant returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function checkDimension(v: number[], o: z.output<typeof options>) {
  if (v.length !== o.dimension)
    throw new ServiceError(
      400,
      "invalid-input",
      "Vector dimension must match the configured collection vector dimension",
      { upstream: "not-sent" },
    );
}
const path = (o: z.output<typeof options>) => `/collections/${encodeURIComponent(o.collection)}`;
const vectorFor = (v: number[], o: z.output<typeof options>) =>
  o.vectorName === undefined ? v : { [o.vectorName]: v };
export const qdrantProvider: ProviderPackage = {
  id: "qdrant",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "qdrant.collections.list",
      description: "List accessible collection identities on one exact database cluster.",
      input: empty,
      options: base,
      output: envelope(z.object({ collections: z.array(z.object({ name: z.string() })) })),
      example: {},
      path: () => "/collections",
    }),
    operation({
      name: "qdrant.collections.get",
      description: "Read configured collection status/counts and dense-vector dimensions/metrics.",
      input: empty,
      options,
      output: envelope(
        z.object({
          status: z.string(),
          optimizer_status: z.union([z.string(), z.object({ error: z.string() })]).optional(),
          points_count: z.number().nullish(),
          indexed_vectors_count: z.number().nullish(),
          segments_count: z.int().optional(),
          config: z.object({ params: z.object({ vectors: vectorsConfig }) }),
        }),
      ),
      example: {},
      path: (_, o) => path(o),
    }),
    operation({
      name: "qdrant.points.count",
      description:
        "Count filtered points with a bounded request timeout and explicit exact/approximate choice.",
      input: z.strictObject({ filter: filter.optional(), exact: z.boolean().default(true) }),
      options,
      output: envelope(z.object({ count: z.int().nonnegative() })),
      example: { exact: true },
      path: (_, o) => `${path(o)}/points/count?timeout=30`,
      body: (i) => ({ exact: i.exact, ...(i.filter === undefined ? {} : { filter: i.filter }) }),
    }),
    operation({
      name: "qdrant.points.query",
      description:
        "Dense-vector nearest-neighbor lookup on one collection and optional named vector, without inference or prefetch.",
      input: z.strictObject({
        values,
        limit: z.int().min(1).max(100).default(10),
        filter: filter.optional(),
        payloadFields: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
        scoreThreshold: z.number().optional(),
      }),
      options,
      output: envelope(
        z.object({
          points: z.array(
            point.omit({ vector: true }).extend({ score: z.number(), version: z.int().optional() }),
          ),
        }),
      ),
      example: { values: [0.1, 0.2], limit: 10 },
      path: (_, o) => `${path(o)}/points/query?timeout=30`,
      prepare: (i, o) => checkDimension(i.values, o),
      body: (i, o) => ({
        query: i.values,
        limit: i.limit,
        with_vector: false,
        with_payload: i.payloadFields ?? false,
        ...(o.vectorName === undefined ? {} : { using: o.vectorName }),
        ...(i.filter === undefined ? {} : { filter: i.filter }),
        ...(i.scoreThreshold === undefined ? {} : { score_threshold: i.scoreThreshold }),
      }),
    }),
    operation({
      name: "qdrant.points.get",
      description:
        "Retrieve up to 100 explicit point IDs and reconcile missing IDs without automatic verification loops.",
      input: z.strictObject({
        ids: z
          .array(pointId)
          .min(1)
          .max(100)
          .refine((v) => new Set(v.map(pointIdentity)).size === v.length),
        withPayload: z.boolean().default(false),
        withVector: z.boolean().default(false),
      }),
      options,
      output: envelope(z.array(point)).extend({
        requestedIds: z.array(pointId),
        missingIds: z.array(pointId),
      }),
      example: { ids: [1] },
      path: (_, o) => `${path(o)}/points?timeout=30`,
      body: (i, o) => ({
        ids: i.ids,
        with_payload: i.withPayload,
        with_vector: i.withVector ? (o.vectorName === undefined ? true : [o.vectorName]) : false,
      }),
      project: (v, i) => {
        const p = envelope(z.array(point)).safeParse(v);
        if (!p.success) return null;
        const requested = new Set(i.ids.map(pointIdentity));
        const observed = new Set(p.data.result.map((v) => pointIdentity(v.id)));
        if (
          [...observed].some((id) => !requested.has(id)) ||
          observed.size !== p.data.result.length
        )
          return null;
        return {
          ...p.data,
          requestedIds: i.ids,
          missingIds: i.ids.filter((id) => !observed.has(pointIdentity(id))),
        };
      },
    }),
    operation({
      name: "qdrant.points.upsert",
      description:
        "Opt-in point overwrite/upsert with explicit IDs, wait=true and preserved completed/acknowledged operation state.",
      input: z.strictObject({
        points: z
          .array(z.strictObject({ id: pointId, values, payload: payload.optional() }))
          .min(1)
          .max(100)
          .refine((a) => new Set(a.map((v) => pointIdentity(v.id))).size === a.length),
      }),
      options: writeOptions,
      output: envelope(
        z.object({
          operation_id: z.int().nonnegative().nullable(),
          status: z.enum(["acknowledged", "completed", "wait_timeout"]),
        }),
      ).extend({ submittedIds: z.array(pointId) }),
      example: { points: [{ id: 1, values: [0.1, 0.2] }] },
      method: "PUT",
      path: (_, o) => `${path(o)}/points?wait=true&timeout=30`,
      prepare: (i, o) => {
        if (!o.allowWrites)
          throw new ServiceError(
            409,
            "operation-disabled",
            "Qdrant point writes require operator allowWrites",
            { upstream: "not-sent" },
          );
        for (const p of i.points) checkDimension(p.values, o);
      },
      body: (i, o) => ({
        points: i.points.map((p) => ({
          id: p.id,
          vector: vectorFor(p.values, o),
          ...(p.payload === undefined ? {} : { payload: p.payload }),
        })),
      }),
      project: (v, i) =>
        typeof v === "object" && v !== null
          ? { ...v, submittedIds: i.points.map((p) => p.id) }
          : null,
    }),
  ],
};
