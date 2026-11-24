import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cursor = z.string().min(1).max(8192);
const options = z
  .strictObject({
    organizationId: z.uuid().optional(),
    workspaceIds: z
      .array(z.string().regex(/^wrkspc_[A-Za-z0-9_-]{1,256}$/))
      .max(20)
      .default([]),
    groupBy: z
      .array(z.enum(["model", "workspace_id", "service_tier", "product"]))
      .max(4)
      .default(["model"]),
    products: z
      .array(z.enum(["messages_api", "message_batches_api", "claude_code"]))
      .max(3)
      .default([]),
  })
  .refine((v) => new Set(v.groupBy).size === v.groupBy.length, "Group dimensions must be distinct");
const range = z
  .strictObject({
    starting_at: z.iso.datetime({ offset: true }),
    ending_at: z.iso.datetime({ offset: true }),
    limit: z.number().int().min(1).max(100).default(20),
    page: cursor.optional(),
  })
  .refine((v) => {
    const a = Date.parse(v.starting_at),
      b = Date.parse(v.ending_at);
    return (
      a >= Date.UTC(2026, 0, 1) &&
      a < b &&
      b - a <= 31 * 86400000 &&
      a % 86400000 === 0 &&
      b % 86400000 === 0
    );
  }, "Use UTC-midnight boundaries on/after 2026-01-01 and a range of at most 31 days");
const group = z.object({
  model: z.string().nullable().optional(),
  workspace_id: z.string().nullable().optional(),
  service_tier: z.string().nullable().optional(),
  product: z.string().nullable().optional(),
});
const usage = z.object({
  uncached_input_tokens: count,
  cache_creation: z.object({ ephemeral_1h_input_tokens: count, ephemeral_5m_input_tokens: count }),
  cache_read_input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  requests: count.nullable().optional(),
  server_tool_use: z.object({ web_search_requests: count.optional() }).optional(),
});
const money = z.object({
  amount: z.string().regex(/^-?\d+\.\d{6}$/),
  list_amount: z.string().regex(/^-?\d+\.\d{6}$/),
  currency: z.literal("USD"),
  requests: count.nullable().optional(),
});
const model = z.object({
  model: z.string(),
  tokens: z.object({ input: count, output: count, cache_read: count, cache_creation: count }),
  estimated_cost: z.object({ currency: z.literal("USD"), amount: z.number().finite() }),
});
const codeRow = z.object({
  date: z.iso.datetime(),
  organization_id: z.uuid(),
  customer_type: z.enum(["api", "subscription"]),
  terminal_type: z.string(),
  subscription_type: z.string().nullable().optional(),
  is_remote: z.boolean().optional(),
  core_metrics: z.object({
    num_sessions: count,
    lines_of_code: z.object({ added: count, removed: count }),
    commits_by_claude_code: count,
    pull_requests_by_claude_code: count,
  }),
  model_breakdown: z.array(model).max(100),
});
function operation(kind: "usage" | "cost" | "claude-code.daily") {
  const code = kind === "claude-code.daily",
    host = code
      ? "https://api.anthropic.com/v1/organizations/usage_report/claude_code"
      : `https://api.anthropic.com/v1/organizations/analytics/${kind}`;
  const input = code
    ? z.strictObject({
        starting_at: z.iso.date(),
        limit: z.number().int().min(1).max(100).default(20),
        page: cursor.optional(),
      })
    : range;
  const row = code
    ? codeRow
    : kind === "usage"
      ? z.object({
          starting_at: z.iso.datetime({ offset: true }),
          ending_at: z.iso.datetime({ offset: true }),
          group,
          usage,
        })
      : z.object({
          starting_at: z.iso.datetime({ offset: true }),
          ending_at: z.iso.datetime({ offset: true }),
          group,
          cost: money,
        });
  const envelope = z.object({
    data: z.array(row).max(100),
    has_more: z.boolean(),
    next_page: cursor.nullable().optional(),
    data_refreshed_at: z.iso.datetime({ offset: true }).nullable().optional(),
  });
  return defineOperation({
    name: `anthropic-usage.${kind}`,
    contractMajor: 1,
    description:
      "Read one narrow organization Admin analytics page with fixed optional workspace/product dimensions and privacy projections; no messages or general administration.",
    requirements: {
      apiHosts: [host],
      authentication: ["static"],
      credentialPlacements: ["header"],
      ownership: ["shared"],
      connection: true,
    },
    input,
    options: options.refine(
      (v) =>
        !code ||
        (!!v.organizationId &&
          v.workspaceIds.length === 0 &&
          v.products.length === 0 &&
          v.groupBy.length === 1 &&
          v.groupBy[0] === "model"),
      "Bind the Claude Code organization UUID",
    ),
    output: z.object({
      httpStatus: z.number().int(),
      result: envelope,
      freshness: z.enum([
        "covered-through-end",
        "possibly-incomplete",
        "unavailable",
        "not-reported",
      ]),
      costUnit: z.enum(["USD cents (decimal string)", "USD cents (estimated)"]).nullable(),
    }),
    example: code
      ? { starting_at: "2026-09-01" }
      : { starting_at: "2026-09-01T00:00:00Z", ending_at: "2026-09-08T00:00:00Z" },
    async run({ input, options, upstream }) {
      const v = input as { starting_at: string; ending_at?: string; limit: number; page?: string },
        q = new URLSearchParams({ starting_at: v.starting_at, limit: String(v.limit) });
      if (v.page) q.set("page", v.page);
      if (!code) {
        q.set("ending_at", v.ending_at!);
        q.set("time_bucket_width", "1d");
        q.set("order_by", "time");
        q.set("order", "asc");
        for (const id of options.workspaceIds) q.append("workspace_ids[]", id);
        for (const field of options.groupBy) q.append("group_by[]", field);
        for (const product of options.products) q.append("products[]", product);
      }
      const response = await upstream.request({
        host,
        path: `?${q}`,
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ["anthropic-version", "2026-10-21"],
          ...(!code
            ? [["anthropic-beta", "analytics-usage-cost-2026-08-24"] as [string, string]]
            : []),
        ],
      });
      const parsed = envelope.safeParse(await readProviderJson(response, "AnthropicUsage"));
      if (
        !parsed.success ||
        parsed.data.data.length > v.limit ||
        (!code && parsed.data.data_refreshed_at === undefined) ||
        (!code && parsed.data.data_refreshed_at === null && parsed.data.data.length > 0) ||
        (parsed.data.has_more && !parsed.data.next_page) ||
        (parsed.data.next_page && parsed.data.next_page === v.page)
      )
        throw new ServiceError(
          502,
          "anthropic-usage-invalid-response",
          "Anthropic returned unexpected bounded analytics",
          { upstream: "may-have-been-sent" },
        );
      for (const r of parsed.data.data) {
        if ("organization_id" in r) {
          if (r.organization_id !== options.organizationId || !r.date.startsWith(v.starting_at))
            throw new ServiceError(
              502,
              "anthropic-usage-binding-mismatch",
              "Anthropic returned another organization/day",
              { upstream: "may-have-been-sent" },
            );
        } else if (
          Date.parse(r.starting_at) >= Date.parse(r.ending_at) ||
          Date.parse(r.starting_at) < Date.parse(v.starting_at) ||
          Date.parse(r.ending_at) > Date.parse(v.ending_at!) ||
          (options.workspaceIds.length &&
            r.group.workspace_id &&
            !options.workspaceIds.includes(r.group.workspace_id))
        )
          throw new ServiceError(
            502,
            "anthropic-usage-binding-mismatch",
            "Anthropic returned data outside the reporting binding",
            { upstream: "may-have-been-sent" },
          );
      }
      return {
        httpStatus: response.status,
        result: parsed.data,
        freshness: code
          ? ("not-reported" as const)
          : parsed.data.data_refreshed_at === null
            ? ("unavailable" as const)
            : Date.parse(parsed.data.data_refreshed_at!) < Date.parse(v.ending_at!)
              ? ("possibly-incomplete" as const)
              : ("covered-through-end" as const),
        costUnit:
          kind === "cost"
            ? ("USD cents (decimal string)" as const)
            : code
              ? ("USD cents (estimated)" as const)
              : null,
      };
    },
  });
}
export const anthropicUsageProvider: ProviderPackage = {
  id: "anthropic-usage",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("usage"), operation("cost"), operation("claude-code.daily")],
};
