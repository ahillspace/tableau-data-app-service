import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const entityId = z.union([id, z.string().regex(/^[A-Za-z0-9_-]{21}$/)]);
const apiBase = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !u.hostname.includes("*") &&
      u.href === v &&
      /^\/(?:[A-Za-z0-9_-]+\/)*api$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}, "Use one exact HTTPS Metabase API base ending in /api");
const options = z.strictObject({ apiBase, queryCardIds: z.array(entityId).max(100).default([]) });
const card = z.object({
  id: entityId,
  name: z.string(),
  type: z.string().optional(),
  description: z.string().nullable().optional(),
  collection_id: z.union([id, z.null()]).optional(),
  display: z.string().optional(),
  archived: z.boolean().optional(),
  updated_at: z.string().optional(),
});
const collection = z.object({
  id: z.union([entityId, z.literal("root")]),
  name: z.string(),
  description: z.string().nullable().optional(),
  archived: z.boolean().optional(),
  can_write: z.boolean().optional(),
});
const item = z.object({
  id: entityId,
  name: z.string(),
  model: z.string(),
  description: z.string().nullable().optional(),
  collection_id: z.union([id, z.null()]).optional(),
});
const dataset = z.object({
  rows: z.array(z.array(z.json())).max(10000),
  cols: z
    .array(
      z.object({
        name: z.string(),
        display_name: z.string().optional(),
        base_type: z.string().optional(),
        semantic_type: z.string().nullable().optional(),
      }),
    )
    .max(500),
  rows_truncated: z.union([z.boolean(), z.number().int().nonnegative()]).optional(),
});
const invalid = () =>
  new ServiceError(
    502,
    "metabase-invalid-response",
    "Metabase returned an unexpected reporting response",
    { upstream: "may-have-been-sent" },
  );
function read<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  result: O,
  route: (v: z.output<I>) => string,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `metabase.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output: z.object({ httpStatus: z.number().int(), result }),
    example,
    async run({ upstream, input, options }) {
      const response = await upstream.request({
        method: "GET",
        host: options.apiBase,
        path: route(input),
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "Metabase");
      const parsed = result.safeParse(raw);
      if (!parsed.success) throw invalid();
      return { httpStatus: response.status, result: parsed.data as z.input<O> };
    },
  });
}
export const metabaseProvider: ProviderPackage = {
  id: "metabase",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    read(
      "collections.list",
      z.strictObject({ archived: z.boolean().default(false) }),
      z.array(collection).max(1000),
      (v) =>
        `/collection?${new URLSearchParams({ archived: String(v.archived), "exclude-other-user-collections": "true" })}`,
      {},
      "Read visible collection metadata, excluding other users personal collections; no unsupported page cursor is invented.",
    ),
    read(
      "collections.items",
      z.strictObject({
        collectionId: entityId,
        q: z.string().max(1024).optional(),
        archived: z.boolean().default(false),
        models: z
          .array(z.enum(["card", "dashboard", "dataset", "metric", "collection"]))
          .min(1)
          .max(5)
          .default(["card", "dashboard"]),
      }),
      z.object({
        data: z.array(item).max(1000),
        total: z.number().int().nonnegative(),
        limit: z.number().int().nonnegative().nullable().optional(),
        offset: z.number().int().nonnegative().nullable().optional(),
      }),
      (v) => {
        const q = new URLSearchParams({
          archived: String(v.archived),
          "sort-column": "name",
          "sort-direction": "asc",
        });
        for (const model of v.models) q.append("models", model);
        if (v.q !== undefined) q.set("q", v.q);
        return `/collection/${v.collectionId}/items?${q}`;
      },
      { collectionId: 1 },
      "Read one native collection-items response with total/limit/offset metadata and projected inventory; no SQL/MBQL or content payload.",
    ),
    read(
      "cards.get",
      z.strictObject({ cardId: entityId }),
      card,
      (v) => `/card/${v.cardId}`,
      { cardId: 1 },
      "Read saved-question/model metadata without native SQL, MBQL, visualization configuration or parameter defaults.",
    ),
    read(
      "dashboards.get",
      z.strictObject({ dashboardId: entityId }),
      z.object({
        id: entityId,
        name: z.string(),
        description: z.string().nullable().optional(),
        collection_id: z.union([id, z.null()]).optional(),
        archived: z.boolean().optional(),
        dashcards: z
          .array(
            z.object({
              id: z.number().int(),
              card_id: entityId.nullable().optional(),
              dashboard_tab_id: z.number().int().nullable().optional(),
              row: z.number().int().optional(),
              col: z.number().int().optional(),
              size_x: z.number().int().optional(),
              size_y: z.number().int().optional(),
            }),
          )
          .max(1000)
          .optional(),
      }),
      (v) => `/dashboard/${v.dashboardId}`,
      { dashboardId: 1 },
      "Read dashboard identity and compact card layout references without embedded queries, text content or user information.",
    ),
    defineOperation({
      name: "metabase.cards.query",
      contractMajor: 1,
      description:
        "Explicitly execute one operator-allowlisted saved card with typed parameter values and normal cache policy; preserve query failure and row-truncation evidence, never retry.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: z.strictObject({
        cardId: entityId,
        parameters: z
          .array(
            z.strictObject({
              id: z.string().min(1).max(256),
              type: z.string().min(1).max(256).optional(),
              value: z.json(),
            }),
          )
          .max(50)
          .default([]),
      }),
      output: z.object({
        httpStatus: z.number().int(),
        outcome: z.enum(["success", "partial", "error"]),
        data: dataset.nullable(),
        rowCount: z.number().int().nonnegative().nullable(),
        cached: z.boolean().optional(),
        errorCode: z.string().optional(),
      }),
      example: { cardId: 1 },
      async run({ upstream, input, options }) {
        if (!options.queryCardIds.some((v) => v === input.cardId))
          throw new ServiceError(
            400,
            "metabase-card-not-allowed",
            "Saved card is not enabled for execution by this operation",
          );
        const body = JSON.stringify({ parameters: input.parameters, ignore_cache: false });
        if (Buffer.byteLength(body) > 65536)
          throw new ServiceError(
            400,
            "metabase-parameters-too-large",
            "Card parameters exceed the named operation bound",
          );
        const response = await upstream.request({
          method: "POST",
          host: options.apiBase,
          path: `/card/${input.cardId}/query`,
          headers: [
            ["accept", "application/json"],
            ["content-type", "application/json"],
          ],
          body,
        });
        const raw = await readProviderJson(response, "Metabase");
        const wire = z
          .object({
            status: z.string(),
            data: z.unknown().optional(),
            row_count: z.number().int().nonnegative().optional(),
            cached: z.boolean().optional(),
          })
          .safeParse(raw);
        if (!wire.success) throw invalid();
        if (wire.data.status !== "completed")
          return {
            httpStatus: response.status,
            outcome: "error" as const,
            data: null,
            rowCount: null,
            errorCode: "METABASE_QUERY_FAILED",
          };
        const parsedData = dataset.safeParse(wire.data.data);
        if (!parsedData.success) throw invalid();
        const data = parsedData.data;
        if (data.rows.some((row) => row.length !== data.cols.length)) throw invalid();
        return {
          httpStatus: response.status,
          outcome: data.rows_truncated ? ("partial" as const) : ("success" as const),
          data,
          rowCount: wire.data.row_count ?? null,
          ...(wire.data.cached === undefined ? {} : { cached: wire.data.cached }),
        };
      },
    }),
  ],
};
