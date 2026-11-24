import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  subdomain: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
});
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().nullable().optional();
const page = {
  page: z.number().int().min(1).max(500).default(1),
  per_page: z.number().int().min(1).max(100).default(30),
};
const ticket = z.object({
  id,
  subject: z.string().nullable().optional(),
  status: z.number().int().optional(),
  priority: z.number().int().optional(),
  source: z.number().int().optional(),
  type: z.string().nullable().optional(),
  requester_id: id.nullable().optional(),
  responder_id: id.nullable().optional(),
  group_id: id.nullable().optional(),
  company_id: id.nullable().optional(),
  product_id: id.nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
  due_by: timestamp,
  fr_due_by: timestamp,
  spam: z.boolean().optional(),
  is_escalated: z.boolean().optional(),
  fr_escalated: z.boolean().optional(),
  stats: z
    .object({ closed_at: timestamp, resolved_at: timestamp, first_responded_at: timestamp })
    .nullable()
    .optional(),
});
const group = z.object({
  id,
  name: z.string(),
  type: z.string().optional(),
  agent_ids: z.array(id).optional(),
  business_calendar_id: id.nullable().optional(),
  created_at: timestamp,
  updated_at: timestamp,
});
const company = z.object({
  id,
  name: z.string(),
  created_at: timestamp,
  updated_at: timestamp,
  health_score: z.string().nullable().optional(),
  account_tier: z.string().nullable().optional(),
  renewal_date: timestamp,
  industry: z.string().nullable().optional(),
});
const field = z.object({
  id,
  name: z.string(),
  label: z.string(),
  type: z.string(),
  default: z.boolean().optional(),
  position: z.number().int().optional(),
  required_for_closure: z.boolean().optional(),
  choices: z.json().optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "freshdesk-invalid-response",
    "Freshdesk returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
function continuation(
  headers: [string, string][],
  origin: string,
  path: string,
  query: URLSearchParams,
  current: number,
) {
  const raw = headers
    .filter(([key]) => key.toLowerCase() === "link")
    .map(([, value]) => value)
    .join(",");
  const matches = [...raw.matchAll(/<\s*([^>]+?)\s*>\s*;\s*rel="next"/g)];
  if (!matches.length) return null;
  if (matches.length !== 1) throw invalid();
  let url: URL;
  try {
    url = new URL(matches[0]![1]!);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== origin ||
    url.pathname !== `/api/v2${path}` ||
    url.username ||
    url.password ||
    url.hash
  )
    throw invalid();
  for (const [key, value] of url.searchParams) {
    if (
      url.searchParams.getAll(key).length !== 1 ||
      !query.has(key) ||
      (key !== "page" && query.get(key) !== value)
    )
      throw invalid();
  }
  const next = url.searchParams.get("page");
  if (
    !next ||
    !/^\d+$/.test(next) ||
    Number(next) !== current + 1 ||
    !Number.isSafeInteger(Number(next))
  )
    throw invalid();
  return Number(next);
}
function operation<I extends z.ZodType, R extends z.ZodType>(config: {
  name: string;
  input: I;
  row: R;
  path: (i: z.output<I>) => string;
  query: (i: z.output<I>) => URLSearchParams;
  example: z.JSONType;
  list?: boolean;
  maxPage?: number;
}) {
  const output = config.list
    ? z.object({
        items: z.array(config.row),
        pagination: z.object({ nextPage: z.number().int().nullable(), limitReached: z.boolean() }),
      })
    : z.object({ data: config.row });
  return defineOperation({
    name: `freshdesk.${config.name}`,
    contractMajor: 1,
    description: `Read Freshdesk ${config.name} within the operator-bound helpdesk`,
    requirements: { authentication: ["static"], credentialPlacements: ["basic"], connection: true },
    options,
    input: config.input,
    output,
    example: config.example,
    errors: [
      "freshdesk-http-error",
      "freshdesk-rate-limited",
      "freshdesk-invalid-response",
      "freshdesk-response-too-large",
    ],
    async run(context) {
      const origin = `https://${context.options.subdomain}.freshdesk.com`,
        path = config.path(context.input),
        query = config.query(context.input);
      const response = await context.upstream.request({
        host: `${origin}/api/v2`,
        path: path + (query.size ? `?${query}` : ""),
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const body = await readProviderJson(response, "Freshdesk");
      if (!config.list) {
        const parsed = config.row.safeParse(body);
        if (!parsed.success) throw invalid();
        return { data: parsed.data as z.input<R> };
      }
      const parsed = z.array(config.row).safeParse(body);
      if (!parsed.success) throw invalid();
      const current = Number(query.get("page") ?? 1);
      const next = continuation(response.headers, origin, path, query, current);
      const max = config.maxPage;
      const limitReached =
        max !== undefined &&
        current >= max &&
        (next !== null || parsed.data.length >= Number(query.get("per_page") ?? 30));
      if (max === undefined && next !== null) throw invalid();
      return {
        items: parsed.data as z.input<R>[],
        pagination: {
          nextPage: max !== undefined && next !== null && next <= max ? next : null,
          limitReached,
        },
      };
    },
  });
}
const pageQuery = (i: { page: number; per_page: number }) =>
  new URLSearchParams({ page: String(i.page), per_page: String(i.per_page) });
const noQuery = () => new URLSearchParams();
const ticketsInput = z.strictObject({
  ...page,
  page: z.number().int().min(1).max(300).default(1),
  updated_since: z.iso.datetime({ offset: true }),
  company_id: id.optional(),
  requester_id: id.optional(),
  includeStats: z.boolean().default(false),
});
const one = z.strictObject({ id });
const statsQuery = (i: { includeStats: boolean }) =>
  new URLSearchParams(i.includeStats ? { include: "stats" } : {});
export const freshdeskProvider: ProviderPackage = {
  id: "freshdesk",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "tickets.list",
      input: ticketsInput,
      row: ticket,
      path: () => "/tickets",
      query: (i) => {
        const q = pageQuery(i);
        q.set("updated_since", i.updated_since);
        q.set("order_by", "updated_at");
        q.set("order_type", "asc");
        if (i.company_id) q.set("company_id", String(i.company_id));
        if (i.requester_id) q.set("requester_id", String(i.requester_id));
        if (i.includeStats) q.set("include", "stats");
        return q;
      },
      example: { updated_since: "2026-11-01T00:00:00Z" },
      list: true,
      maxPage: 300,
    }),
    operation({
      name: "tickets.get",
      input: z.strictObject({ id, includeStats: z.boolean().default(false) }),
      row: ticket,
      path: (i) => `/tickets/${i.id}`,
      query: statsQuery,
      example: { id: 1 },
    }),
    operation({
      name: "groups.list",
      input: z.strictObject(page),
      row: group,
      path: () => "/admin/groups",
      query: pageQuery,
      example: {},
      list: true,
      maxPage: 500,
    }),
    operation({
      name: "groups.get",
      input: one,
      row: group,
      path: (i) => `/admin/groups/${i.id}`,
      query: noQuery,
      example: { id: 1 },
    }),
    operation({
      name: "companies.list",
      input: z.strictObject({
        ...page,
        updated_since: z.iso.datetime({ offset: true }).optional(),
      }),
      row: company,
      path: () => "/companies",
      query: (i) => {
        const q = pageQuery(i);
        if (i.updated_since) q.set("updated_since", i.updated_since);
        return q;
      },
      example: {},
      list: true,
      maxPage: 500,
    }),
    operation({
      name: "companies.get",
      input: one,
      row: company,
      path: (i) => `/companies/${i.id}`,
      query: noQuery,
      example: { id: 1 },
    }),
    operation({
      name: "ticket-fields.list",
      input: z.strictObject({}),
      row: field,
      path: () => "/ticket_fields",
      query: noQuery,
      example: {},
      list: true,
    }),
  ],
};
