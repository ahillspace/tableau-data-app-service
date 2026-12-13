import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const pageRange = z.number().int().min(1).max(1000000);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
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
}, "Use one exact HTTPS Redash API base ending in /api");
const options = z.strictObject({
  apiBase,
  keyKind: z.enum(["query", "user"]).default("query"),
  queryIds: z.array(id).max(100).default([]),
});
const query = z.object({
  id,
  name: z.string(),
  description: z.string().nullable().optional(),
  is_archived: z.boolean().optional(),
  is_draft: z.boolean().optional(),
  updated_at: z.string().optional(),
  latest_query_data_id: z.number().int().nullable().optional(),
  data_source_id: z.number().int().nullable().optional(),
  tags: z.array(z.string()).optional(),
});
const dashboard = z.object({
  id,
  name: z.string(),
  slug: z.string(),
  is_archived: z.boolean().optional(),
  is_draft: z.boolean().optional(),
  updated_at: z.string().optional(),
  widgets: z
    .array(
      z.object({
        id,
        visualization: z
          .object({
            id,
            name: z.string().optional(),
            query: z.object({ id, name: z.string().optional() }).optional(),
          })
          .nullable()
          .optional(),
      }),
    )
    .max(1000)
    .nullable()
    .optional(),
});
// Keep JSON shape and number safety in one walk without reparsing and copying every nested cell.
function isExactJson(value: unknown): boolean {
  if (typeof value === "number")
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (Array.isArray(value)) {
    for (const entry of value) if (!isExactJson(entry)) return false;
    return true;
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    return (
      (prototype === Object.prototype || prototype === null) &&
      Object.getOwnPropertySymbols(value).every(
        (key) => !Object.prototype.propertyIsEnumerable.call(value, key),
      ) &&
      Object.values(value).every(isExactJson)
    );
  }
  return false;
}
const result = z.object({
  query_result: z.object({
    id,
    data: z.object({
      columns: z
        .array(
          z.object({
            name: z.string(),
            type: z.string().nullable().optional(),
            friendly_name: z.string().optional(),
          }),
        )
        .max(500),
      rows: z.array(z.record(z.string(), z.unknown())).max(10000).refine(isExactJson),
    }),
    runtime: z.number().finite().nonnegative().optional(),
    retrieved_at: z.string().optional(),
    data_source_id: z.number().int().optional(),
  }),
});
const paging = {
  page: pageRange.default(1),
  page_size: z.number().int().min(1).max(250).default(25),
  q: z.string().max(1024).optional(),
};
function paginated<O extends z.ZodType>(item: O) {
  return z.object({
    count: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    page_size: z.number().int().positive(),
    results: z.array(item),
  });
}
function read<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  output: O,
  path: (v: z.output<I>) => string,
  example: z.JSONType,
  description: string,
  userOnly = false,
) {
  return defineOperation({
    name: `redash.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result: output,
      nextPage: z.number().int().nullable(),
      limitReached: z.boolean(),
    }),
    example,
    async run({ upstream, input, options }) {
      if (userOnly && options.keyKind !== "user")
        throw new ServiceError(
          400,
          "redash-user-key-required",
          "This inventory/read requires an explicitly configured user API key",
        );
      if (
        "queryId" in (input as object) &&
        !options.queryIds.includes((input as { queryId: number }).queryId)
      )
        throw new ServiceError(
          400,
          "redash-query-not-allowed",
          "Query is outside the operation allowlist",
        );
      const response = await upstream.request({
        method: "GET",
        host: options.apiBase,
        path: path(input),
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "Redash");
      const parsed = output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "redash-invalid-response",
          "Redash returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      const identity = parsed.data as {
        id?: number;
        slug?: string;
        query_result?: { id: number };
      };
      if (
        (name === "queries.get" && identity.id !== (input as { queryId: number }).queryId) ||
        (name === "results.get" &&
          identity.query_result?.id !== (input as { resultId: number }).resultId) ||
        (name === "dashboards.get" &&
          identity.slug !== (input as { dashboardSlug: string }).dashboardSlug)
      )
        throw new ServiceError(
          502,
          "redash-invalid-response",
          "Redash returned unexpected report identity",
          { upstream: "may-have-been-sent" },
        );
      const p = parsed.data as {
        count?: number;
        page?: number;
        page_size?: number;
        results?: unknown[];
      };
      if (p.results && p.page_size !== undefined && p.results.length > p.page_size)
        throw new ServiceError(502, "redash-invalid-response", "Redash exceeded its page size", {
          upstream: "may-have-been-sent",
        });
      const nextPage =
        p.count !== undefined &&
        p.page !== undefined &&
        p.page_size !== undefined &&
        p.page * p.page_size < p.count
          ? p.page + 1
          : null;
      const continuation = numericContinuation(nextPage, pageRange);
      return {
        httpStatus: response.status,
        result: parsed.data as z.input<O>,
        nextPage: continuation.cursor,
        limitReached: continuation.limitReached,
      };
    },
  });
}
function params(v: z.output<z.ZodObject<typeof paging>>) {
  const q = new URLSearchParams({ page: String(v.page), page_size: String(v.page_size) });
  if (v.q !== undefined) q.set("q", v.q);
  return q;
}
export const redashProvider: ProviderPackage = {
  id: "redash",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    read(
      "queries.list",
      z.strictObject(paging),
      paginated(query),
      (v) => `/queries?${params(v)}`,
      {},
      "Read one visible query metadata page with a user API key, omitting SQL, API keys, parameters and visualization payloads.",
      true,
    ),
    read(
      "queries.get",
      z.strictObject({ queryId: id }),
      query,
      (v) => `/queries/${v.queryId}`,
      { queryId: 1 },
      "Read one explicitly allowed query metadata record; query-scoped or user API key authority remains enforced by Redash.",
    ),
    read(
      "queries.cached",
      z.strictObject({ queryId: id }),
      result,
      (v) => `/queries/${v.queryId}/results`,
      { queryId: 1 },
      "Read the latest cached non-parameterized result for an allowed query without executing SQL or refreshing stale data; no result pagination is invented.",
    ),
    read(
      "results.get",
      z.strictObject({ resultId: id }),
      result,
      (v) => `/query_results/${v.resultId}`,
      { resultId: 1 },
      "Read an exact known result ID with a user key; query-scoped keys must use their query-ID route.",
      true,
    ),
    read(
      "dashboards.list",
      z.strictObject(paging),
      paginated(dashboard),
      (v) => `/dashboards?${params(v)}`,
      {},
      "Read one user-authorized dashboard metadata page, not its rendered data or embedded queries.",
      true,
    ),
    read(
      "dashboards.get",
      z.strictObject({ dashboardSlug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/) }),
      dashboard,
      (v) => `/dashboards/${v.dashboardSlug}?legacy=true`,
      { dashboardSlug: "business" },
      "Read one dashboard identity and compact widget/query references; omit text, SQL, keys and visualization configuration.",
      true,
    ),
  ],
};
