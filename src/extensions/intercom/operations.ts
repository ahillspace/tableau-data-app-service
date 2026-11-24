import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const intercomApiVersion = "2.18";
const origins = {
  us: "https://api.intercom.io",
  eu: "https://api.eu.intercom.io",
  au: "https://api.au.intercom.io",
} as const;
const id = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+$/);
const integer = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(16384);
const cursorInput = {
  per_page: z.number().int().min(1).max(150).default(50),
  starting_after: cursor.optional(),
};
const pageInput = {
  page: z.number().int().min(1).max(100000).default(1),
  per_page: z.number().int().min(1).max(60).default(50),
};
const pages = z
  .object({
    page: count.optional(),
    per_page: count.optional(),
    total_pages: count.optional(),
    next: z
      .object({ page: count.optional(), starting_after: cursor.optional() })
      .nullable()
      .optional(),
  })
  .nullable();
const contact = z.object({
  id: z.string(),
  external_id: z.string().nullable().optional(),
  workspace_id: z.string().optional(),
  role: z.string().optional(),
  name: z.string().nullable().optional(),
  owner_id: z.string().nullable().optional(),
  created_at: integer.optional(),
  updated_at: integer.optional(),
  signed_up_at: integer.nullable().optional(),
  last_seen_at: integer.nullable().optional(),
  unsubscribed_from_emails: z.boolean().optional(),
});
const company = z.object({
  id: z.string(),
  company_id: z.string().optional(),
  name: z.string().optional(),
  app_id: z.string().optional(),
  created_at: integer.optional(),
  updated_at: integer.optional(),
  remote_created_at: integer.optional(),
  last_request_at: integer.optional(),
  size: count.optional(),
  industry: z.string().optional(),
  session_count: count.optional(),
  user_count: count.optional(),
  plan: z.object({ id: z.string().optional(), name: z.string().optional() }).optional(),
});
const statisticsFields = [
  "time_to_assignment",
  "time_to_admin_reply",
  "time_to_first_close",
  "time_to_last_close",
  "median_time_to_reply",
  "first_contact_reply_at",
  "first_assignment_at",
  "first_admin_reply_at",
  "first_close_at",
  "last_assignment_at",
  "last_assignment_admin_reply_at",
  "last_contact_reply_at",
  "last_admin_reply_at",
  "last_close_at",
  "count_reopens",
  "count_assignments",
  "count_conversation_parts",
  "assigned_team_first_response_time",
  "assigned_team_first_response_time_in_office_hours",
  "handling_time",
  "adjusted_handling_time",
];
const statistics = z
  .object(Object.fromEntries(statisticsFields.map((k) => [k, integer.nullable().optional()])))
  .nullable();
const part = z.object({
  id: z.string(),
  part_type: z.string().optional(),
  created_at: integer.optional(),
  updated_at: integer.optional(),
  notified_at: integer.optional(),
});
const conversation = z.object({
  id: z.string(),
  created_at: integer.optional(),
  updated_at: integer.optional(),
  waiting_since: integer.nullable().optional(),
  snoozed_until: integer.nullable().optional(),
  open: z.boolean().optional(),
  state: z.string().optional(),
  read: z.boolean().optional(),
  priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(),
  admin_assignee_id: integer.nullable().optional(),
  team_assignee_id: integer.nullable().optional(),
  contacts: z
    .object({
      contacts: z.array(
        z.object({ id: z.string(), external_id: z.string().nullable().optional() }),
      ),
    })
    .optional(),
  statistics: statistics.optional(),
  conversation_rating: z
    .object({
      rating: integer.optional(),
      created_at: integer.optional(),
      updated_at: integer.optional(),
    })
    .nullable()
    .optional(),
  ai_agent_participated: z.boolean().optional(),
  sales_agent_participated: z.boolean().optional(),
  conversation_parts: z
    .object({
      conversation_parts: z.array(part),
      total_count: count.optional(),
      pages: pages.optional(),
    })
    .optional(),
});
const list = (item: z.ZodType, key = "data") =>
  z.object({
    [key]: z.array(item),
    total_count: count.nullable().optional(),
    pages: pages.optional(),
  });
function leaf(fields: [string, ...string[]], kind: "string" | "integer" | "datetime" | "boolean") {
  const operators =
    kind === "string"
      ? z.enum(["=", "!=", "IN", "NIN", "~", "!~", "^", "$"])
      : kind === "boolean"
        ? z.enum(["=", "!="])
        : kind === "datetime"
          ? z.enum(["=", "!=", "<", "<=", ">", ">="])
          : z.enum(["=", "!=", "IN", "NIN", "<", "<=", ">", ">="]);
  const scalar =
    kind === "string" ? z.string().max(1000) : kind === "boolean" ? z.boolean() : integer;
  return z
    .strictObject({
      field: z.enum(fields),
      operator: operators,
      value: z.union([scalar, z.array(scalar).min(1).max(100), z.null()]),
    })
    .refine(
      (v) =>
        ["IN", "NIN"].includes(v.operator)
          ? Array.isArray(v.value)
          : !Array.isArray(v.value) &&
            (v.value !== null || v.operator === "=" || v.operator === "!="),
      "Membership requires an array; other operators require a scalar",
    );
}
const contactLeaf = z.union([
  leaf(["id", "role", "name", "external_id"], "string"),
  leaf(["created_at", "updated_at", "signed_up_at", "last_seen_at"], "datetime"),
  leaf(["owner_id"], "integer"),
  leaf(["unsubscribed_from_emails", "has_hard_bounced", "marked_email_as_spam"], "boolean"),
]);
const conversationLeaf = z.union([
  leaf(["state", "priority", "source.type", "contact_ids", "teammate_ids", "tag_ids"], "string"),
  leaf(["created_at", "updated_at", "waiting_since", "snoozed_until"], "datetime"),
  leaf(
    [
      "id",
      "admin_assignee_id",
      "team_assignee_id",
      "statistics.count_reopens",
      "statistics.count_assignments",
      "statistics.time_to_admin_reply",
    ],
    "integer",
  ),
  leaf(["open", "read", "ai_agent_participated"], "boolean"),
]);
const search = (filter: z.ZodType) =>
  z.strictObject({
    query: z.union([
      filter,
      z.strictObject({ operator: z.enum(["AND", "OR"]), value: z.array(filter).min(1).max(15) }),
    ]),
    pagination: z.strictObject(cursorInput).default({ per_page: 50 }),
    sort: z
      .strictObject({
        field: z.enum(["created_at", "updated_at"]),
        order: z.enum(["ascending", "descending"]).default("descending"),
      })
      .optional(),
  });
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  method?: "POST";
  paging?: "cursor" | "page";
  parts?: boolean;
  query?: Record<string, string>;
};
const descriptors: Descriptor[] = [
  {
    name: "contacts.list",
    path: "/contacts",
    input: z.strictObject(cursorInput),
    output: list(contact),
    example: {},
    paging: "cursor",
  },
  {
    name: "contacts.get",
    path: "/contacts/{contact_id}",
    input: z.strictObject({ contact_id: id }),
    output: contact,
    example: { contact_id: "example_contact" },
  },
  {
    name: "contacts.search",
    path: "/contacts/search",
    input: search(contactLeaf),
    output: list(contact),
    example: { query: { field: "role", operator: "=", value: "user" } },
    method: "POST",
    paging: "cursor",
  },
  {
    name: "companies.list",
    path: "/companies",
    input: z.strictObject({ ...pageInput, tag_id: id.optional(), segment_id: id.optional() }),
    output: list(company),
    example: {},
    paging: "page",
  },
  {
    name: "companies.get",
    path: "/companies/{company_id}",
    input: z.strictObject({ company_id: id }),
    output: company,
    example: { company_id: "example_company" },
  },
  {
    name: "companies.scroll",
    path: "/companies/scroll",
    input: z.strictObject({ scroll_param: cursor.optional() }),
    output: z.object({
      data: z.array(company),
      scroll_param: z.string().optional(),
      total_count: z.null().optional(),
      pages: z.null().optional(),
    }),
    example: {},
  },
  {
    name: "contacts.companies",
    path: "/contacts/{contact_id}/companies",
    input: z.strictObject({
      contact_id: id,
      ...pageInput,
      order: z.enum(["asc", "desc"]).optional(),
    }),
    output: list(company),
    example: { contact_id: "example_contact" },
    paging: "page",
  },
  {
    name: "companies.contacts",
    path: "/companies/{company_id}/contacts",
    input: z.strictObject({ company_id: id, ...cursorInput }),
    output: list(contact),
    example: { company_id: "example_company" },
    paging: "cursor",
  },
  {
    name: "conversations.list",
    path: "/conversations",
    input: z.strictObject(cursorInput),
    output: list(conversation, "conversations"),
    example: {},
    paging: "cursor",
  },
  {
    name: "conversations.search",
    path: "/conversations/search",
    input: search(conversationLeaf),
    output: list(conversation, "conversations"),
    example: { query: { field: "state", operator: "=", value: "open" } },
    method: "POST",
    paging: "cursor",
  },
  {
    name: "conversations.get",
    path: "/conversations/{conversation_id}",
    input: z.strictObject({
      conversation_id: id,
      page: z.number().int().min(1).max(100000).default(1),
      per_page: z.number().int().min(1).max(500).default(100),
      parts_created_after: integer.optional(),
      parts_created_before: integer.optional(),
    }),
    output: conversation,
    example: { conversation_id: "123" },
    parts: true,
  },
];
function invalid(): never {
  throw new ServiceError(
    502,
    "intercom-invalid-response",
    "Intercom returned an unexpected reporting envelope",
    { upstream: "may-have-been-sent" },
  );
}
function normalizePages(
  raw: unknown,
  host: string,
  path: string,
  mode: "cursor" | "page",
): unknown {
  if (raw == null) return raw;
  if (typeof raw !== "object" || Array.isArray(raw)) return invalid();
  const value = raw as Record<string, unknown>;
  let next = value.next;
  if (typeof next === "string") {
    try {
      const url = new URL(next, host);
      if (url.origin !== host || url.pathname !== path || url.username || url.password || url.hash)
        return invalid();
      const key = mode === "page" ? "page" : "starting_after";
      const values = url.searchParams.getAll(key);
      if (values.length !== 1) return invalid();
      if (key === "page" && !/^\d+$/.test(values[0] ?? "")) return invalid();
      next = key === "page" ? { page: Number(values[0]) } : { starting_after: values[0] };
    } catch {
      return invalid();
    }
  }
  const parsed = pages.safeParse({ ...value, next });
  if (!parsed.success) return invalid();
  if (
    parsed.data?.next &&
    (mode === "cursor" ? !parsed.data.next.starting_after : !parsed.data.next.page)
  )
    return invalid();
  if (
    mode === "page" &&
    parsed.data?.next?.page !== undefined &&
    parsed.data.page !== undefined &&
    parsed.data.next.page <= parsed.data.page
  )
    return invalid();
  return parsed.data;
}
function operation(d: Descriptor) {
  const fields = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return defineOperation({
    name: `intercom.${d.name}`,
    contractMajor: 1,
    description: `Read Intercom ${d.name} with API 2.18 and fixed regional origin; projected business metadata without message bodies or addresses, one page and no replay.`,
    requirements: { authentication: ["static"], connection: true },
    options: z.strictObject({ region: z.enum(["us", "eu", "au"]).default("us") }),
    input: d.input,
    output: z.object({ data: d.output }),
    example: d.example,
    errors: [
      "intercom-http-error",
      "intercom-rate-limited",
      "intercom-invalid-response",
      "intercom-response-too-large",
      "intercom-contact-merged",
    ],
    async run({ input: supplied, options, upstream }) {
      const input = supplied as Record<string, unknown>;
      const host = origins[options.region];
      const path = d.path.replace(/\{([^}]+)\}/g, (_, k: string) =>
        encodeURIComponent(String(input[k])),
      );
      const query = new URLSearchParams(d.query);
      if (!d.method)
        for (const [k, v] of Object.entries(input))
          if (v !== undefined && !fields.includes(k)) query.set(k, String(v));
      const response = await upstream.request({
        host,
        method: d.method ?? "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [
          ["accept", "application/json"],
          ["Intercom-Version", intercomApiVersion],
          ...(d.method ? [["content-type", "application/json"] as [string, string]] : []),
        ],
        ...(d.method ? { body: JSON.stringify(input) } : {}),
      });
      if (response.status === 410 && d.name === "contacts.get") {
        response.body.destroy();
        throw new ServiceError(
          410,
          "intercom-contact-merged",
          "Intercom contact was merged; reconcile its canonical identity through an explicitly authorized lookup",
          { upstream: "may-have-been-sent", upstreamStatus: 410 },
        );
      }
      if (response.status === 429) {
        response.body.destroy();
        const get = (name: string) => response.headers.find(([k]) => k.toLowerCase() === name)?.[1];
        const after = get("retry-after");
        const reset = get("x-ratelimit-reset");
        const candidates = [
          after && /^\d+$/.test(after) ? Number(after) : undefined,
          reset && /^\d+$/.test(reset) && Number.isSafeInteger(Number(reset))
            ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000))
            : undefined,
        ].filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
        throw new ServiceError(
          429,
          "intercom-rate-limited",
          "Intercom rate limit exceeded; request was not retried",
          {
            upstream: "may-have-been-sent",
            upstreamStatus: 429,
            ...(candidates.length ? { retryAfterSeconds: Math.max(...candidates) } : {}),
          },
        );
      }
      const raw = await readProviderJson(response, "Intercom");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
      const data = { ...raw } as Record<string, unknown>;
      if (d.paging && data.pages !== undefined)
        data.pages = normalizePages(data.pages, host, path, d.paging);
      if (
        d.parts &&
        data.conversation_parts &&
        typeof data.conversation_parts === "object" &&
        !Array.isArray(data.conversation_parts)
      ) {
        const parts = { ...data.conversation_parts } as Record<string, unknown>;
        if (parts.pages !== undefined)
          parts.pages = normalizePages(parts.pages, host, path, "page");
        data.conversation_parts = parts;
      }
      const parsed = d.output.safeParse(data);
      if (!parsed.success) return invalid();
      return { data: parsed.data };
    },
  });
}
export const intercomProvider: ProviderPackage = {
  id: "intercom",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
