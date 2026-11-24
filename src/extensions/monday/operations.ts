import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const mondayApiVersion = "2026-10";
export const mondaySchemaSource = "https://api.monday.com/v2/get_schema?version=2026-10";
const host = "https://api.monday.com";
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const ids = z.array(id).min(1).max(100);
const columnIds = z.array(z.string().min(1).max(100)).min(1).max(100).optional();
const page = {
  limit: z.number().int().min(1).max(100).default(25),
  page: z.number().int().min(1).max(10000).default(1),
};
const state = z.enum(["active", "all", "archived", "deleted"]);
const reference = z.object({ id: z.string(), name: z.string().nullable().optional() });
const column = z.object({
  id: z.string(),
  title: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  settings_str: z.string().nullable().optional(),
  archived: z.boolean().nullable().optional(),
});
const group = z.object({
  id: z.string(),
  title: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
});
const columnValue = z.object({
  id: z.string(),
  type: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  value: z.json().optional(),
});
const item = reference.extend({
  state: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  board: reference.nullable().optional(),
  group: group.nullable().optional(),
  column_values: z.array(columnValue.nullable()).nullable().optional(),
});
const board = reference.extend({
  description: z.string().nullable().optional(),
  board_kind: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  hierarchy_type: z.string().nullable().optional(),
  items_count: z.number().int().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  workspace_id: z.string().nullable().optional(),
  columns: z.array(column.nullable()).nullable().optional(),
  groups: z.array(group.nullable()).nullable().optional(),
});
const itemsPage = z.object({
  cursor: z.string().nullable(),
  items: z.array(item.nullable()).nullable(),
});
const complexity = z.object({
  before: z.number().int(),
  query: z.number().int(),
  after: z.number().int(),
  reset_in_x_seconds: z.number().int(),
});
const complexFields = "complexity { before query after reset_in_x_seconds }";
const boardFields =
  "id name description board_kind state hierarchy_type items_count updated_at workspace_id";
const itemFields =
  "id name state created_at updated_at board { id name } group { id title color } column_values(ids: $column_ids) { id type text value }";
const safeCode = z.enum([
  "UserUnauthorizedException",
  "UserAccessDeniedException",
  "InvalidArgumentException",
  "InvalidColumnIdException",
  "InvalidBoardIdException",
  "ResourceNotFoundException",
  "CursorException",
  "ComplexityException",
  "COMPLEXITY_BUDGET_EXHAUSTED",
  "COMPLEXITY_LIMIT_EXCEEDED",
  "DAILY_LIMIT_EXCEEDED",
  "MinuteRateLimitException",
  "IP_RATE_LIMIT_EXCEEDED",
  "maxConcurrentRequestsExceeded",
  "API_TEMPORARILY_BLOCKED",
  "GRAPHQL_VALIDATION_FAILED",
]);
const envelope = z
  .object({
    data: z.record(z.string(), z.json()).nullable().optional(),
    errors: z
      .array(
        z.object({
          path: z.array(z.union([z.string(), z.number().int()])).optional(),
          extensions: z
            .object({ code: z.string().optional(), retry_in_seconds: z.number().optional() })
            .optional(),
        }),
      )
      .optional(),
  })
  .refine((v) => v.data != null || !!v.errors?.length);
function operation<I extends z.ZodType>(
  name: string,
  input: I,
  query: string,
  dataSchema: z.ZodType,
  example: z.JSONType,
) {
  return defineOperation({
    name: `monday.${name}`,
    contractMajor: 1,
    description: `Read monday.com ${name} using fixed 2026-10 GraphQL. One bounded page, explicit partial errors and complexity; no replay.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options: z.strictObject({}),
    input,
    output: z.object({
      outcome: z.enum(["success", "partial", "error"]),
      httpStatus: z.number().int(),
      data: dataSchema.nullable(),
      errors: z.array(
        z.object({
          message: z.string(),
          path: z.array(z.union([z.string(), z.number().int()])).optional(),
          code: safeCode.optional(),
        }),
      ),
      retryAfterSeconds: z.number().int().nonnegative().optional(),
    }),
    example,
    errors: [
      "monday-http-error",
      "monday-rate-limited",
      "monday-invalid-response",
      "monday-response-too-large",
    ],
    async run({ input: variables, upstream }) {
      const response = await upstream.request({
        host,
        method: "POST",
        path: "/v2",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
          ["API-Version", mondayApiVersion],
        ],
        body: JSON.stringify({ query, variables }),
      });
      const raw =
        response.status === 400
          ? await readProviderJsonBody(response, "Monday")
          : await readProviderJson(response, "Monday");
      const parsed = envelope.safeParse(raw);
      if (!parsed.success || (response.status === 400 && !parsed.data.errors?.length))
        throw new ServiceError(
          502,
          "monday-invalid-response",
          "monday.com returned an invalid GraphQL envelope",
          { upstream: "may-have-been-sent" },
        );
      const errors = (parsed.data.errors ?? []).map((e) => ({
        message: "monday.com GraphQL field failed",
        ...(e.path ? { path: e.path } : {}),
        ...(safeCode.safeParse(e.extensions?.code).success
          ? { code: safeCode.parse(e.extensions?.code) }
          : {}),
      }));
      const data = parsed.data.data == null ? null : dataSchema.safeParse(parsed.data.data);
      if (data && !data.success)
        throw new ServiceError(
          502,
          "monday-invalid-response",
          "monday.com returned an unexpected query result",
          { upstream: "may-have-been-sent" },
        );
      const retry = response.headers.find(([k]) => k.toLowerCase() === "retry-after")?.[1];
      const hints = [
        retry && /^\d+$/.test(retry) ? Number(retry) : undefined,
        ...(parsed.data.errors ?? []).map((e) => e.extensions?.retry_in_seconds),
      ].filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
      const useful =
        data?.success &&
        data.data &&
        Object.entries(data.data as Record<string, unknown>).some(
          ([key, value]) =>
            key !== "complexity" &&
            value !== null &&
            (!Array.isArray(value) || value.some((v) => v !== null)),
        );
      return {
        outcome: errors.length
          ? useful
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        httpStatus: response.status,
        data: data?.success ? data.data : null,
        errors,
        ...(hints.length ? { retryAfterSeconds: Math.max(...hints) } : {}),
      };
    },
  });
}
const boardData = z.object({
  boards: z.array(board.nullable()).nullable(),
  complexity: complexity.nullable().optional(),
});
export const mondayProvider: ProviderPackage = {
  id: "monday",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "boards.list",
      z.strictObject({
        ...page,
        ids: ids.optional(),
        workspace_ids: z.array(id.nullable()).min(1).max(100).optional(),
        board_kind: z.enum(["private", "public", "share"]).optional(),
        state: state.optional(),
      }),
      `query($limit: Int, $page: Int, $ids: [ID!], $workspace_ids: [ID], $board_kind: BoardKind, $state: State) { boards(limit: $limit, page: $page, ids: $ids, workspace_ids: $workspace_ids, board_kind: $board_kind, state: $state) { ${boardFields} } ${complexFields} }`,
      boardData,
      {},
    ),
    operation(
      "boards.get",
      z.strictObject({ ids: z.array(id).min(1).max(10) }),
      `query($ids: [ID!]) { boards(ids: $ids) { ${boardFields} columns { id title description type settings_str archived } groups { id title color } } ${complexFields} }`,
      boardData,
      { ids: ["123"] },
    ),
    operation(
      "items.get",
      z.strictObject({ ids, column_ids: columnIds, exclude_nonactive: z.boolean().optional() }),
      `query($ids: [ID!], $column_ids: [String!], $exclude_nonactive: Boolean) { items(ids: $ids, limit: 100, exclude_nonactive: $exclude_nonactive) { ${itemFields} } ${complexFields} }`,
      z.object({
        items: z.array(item.nullable()).nullable(),
        complexity: complexity.nullable().optional(),
      }),
      { ids: ["123"] },
    ),
    operation(
      "items.page",
      z.strictObject({
        board_id: id,
        limit: z.number().int().min(1).max(500).default(100),
        column_ids: columnIds,
      }),
      `query($board_id: ID!, $limit: Int!, $column_ids: [String!]) { boards(ids: [$board_id]) { id items_page(limit: $limit) { cursor items { ${itemFields} } } } ${complexFields} }`,
      z.object({
        boards: z
          .array(z.object({ id: z.string(), items_page: itemsPage.nullable() }).nullable())
          .nullable(),
        complexity: complexity.nullable().optional(),
      }),
      { board_id: "123" },
    ),
    operation(
      "items.next-page",
      z.strictObject({
        cursor: z.string().min(1).max(16384),
        limit: z.number().int().min(1).max(500).default(100),
        column_ids: columnIds,
      }),
      `query($cursor: String!, $limit: Int!, $column_ids: [String!]) { next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${itemFields} } } ${complexFields} }`,
      z.object({
        next_items_page: itemsPage.nullable(),
        complexity: complexity.nullable().optional(),
      }),
      { cursor: "opaque" },
    ),
    operation(
      "workspaces.list",
      z.strictObject({
        ...page,
        ids: ids.optional(),
        kind: z.enum(["open", "closed", "template"]).optional(),
        membership_kind: z.enum(["all", "member"]).optional(),
        state: state.optional(),
      }),
      `query($limit: Int, $page: Int, $ids: [ID!], $kind: WorkspaceKind, $membership_kind: WorkspaceMembershipKind, $state: State) { workspaces(limit: $limit, page: $page, ids: $ids, kind: $kind, membership_kind: $membership_kind, state: $state) { id name kind description state } ${complexFields} }`,
      z.object({
        workspaces: z
          .array(
            reference
              .extend({
                kind: z.string().nullable().optional(),
                description: z.string().nullable().optional(),
                state: z.string().nullable().optional(),
              })
              .nullable(),
          )
          .nullable(),
        complexity: complexity.nullable().optional(),
      }),
      {},
    ),
  ],
};
