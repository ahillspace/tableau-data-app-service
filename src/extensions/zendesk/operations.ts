import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  tenantOrigin: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.zendesk\.com$/),
});
const id = z.int().positive();
const empty = z.strictObject({});
const opaque = z.string().min(1).max(16384);
const page = { pageSize: z.int().min(1).max(100).default(100), after: opaque.optional() };
const meta = z.object({
  has_more: z.boolean(),
  after_cursor: z.string().nullable(),
  before_cursor: z.string().nullable().optional(),
});
const ticket = z.object({
  id,
  subject: z.string().nullable().optional(),
  status: z.string().optional(),
  priority: z.string().nullable().optional(),
  requester_id: id.optional(),
  assignee_id: id.nullable().optional(),
  organization_id: id.nullable().optional(),
  created_at: z.string().optional(),
  updated_at: z.string(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.array(z.object({ id, value: z.json() })).optional(),
});
const user = z.object({
  id,
  name: z.string(),
  email: z.string().nullable().optional(),
  role: z.string().optional(),
  organization_id: id.nullable().optional(),
  active: z.boolean().optional(),
});
const organization = z.object({
  id,
  name: z.string(),
  domain_names: z.array(z.string()).optional(),
  organization_fields: z.record(z.string(), z.json()).optional(),
});
const comment = z.strictObject({
  body: z
    .string()
    .min(1)
    .max(64000)
    .refine(
      (v) => Buffer.byteLength(v, "utf8") <= 64000,
      "Comment body cannot exceed 64000 UTF-8 bytes",
    ),
  public: z.boolean(),
});
const updates = z
  .strictObject({
    subject: z.string().min(1).max(1024).optional(),
    status: z.enum(["new", "open", "pending", "hold", "solved"]).optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).nullable().optional(),
    assignee_id: id.nullable().optional(),
    organization_id: id.nullable().optional(),
    tags: z.array(z.string().min(1)).max(100).optional(),
    custom_fields: z
      .array(z.strictObject({ id, value: z.json() }))
      .max(1000)
      .optional(),
    comment: comment.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "At least one update required");
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "zendesk-update-conflict",
];
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Zendesk returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function query(input: Record<string, unknown>) {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(input))
    if (value !== undefined) result.set(key, String(value));
  return result.size ? `?${result}` : "";
}
function cursorQuery(input: { pageSize: number; after?: string | undefined }) {
  return query({ "page[size]": input.pageSize, "page[after]": input.after });
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  method?: string;
  path(input: z.output<I>): string;
  body?(input: z.output<I>): unknown;
  project?(value: unknown, input: z.output<I>): unknown;
  safeUpdate?: boolean;
}) {
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { authentication: ["static", "authorization_code"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const body = config.body?.(context.input);
      const response = await context.upstream.request({
        host: context.options.tenantOrigin,
        path: config.path(context.input),
        method: config.method ?? "GET",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (config.safeUpdate && response.status === 409) {
        response.body.destroy();
        throw new ServiceError(
          409,
          "zendesk-update-conflict",
          "Ticket changed; read its current updated_at before deciding how to update",
          { upstream: "may-have-been-sent" },
        );
      }
      const raw = await readProviderJson(response);
      const parsed = config.output.safeParse(
        config.project ? config.project(raw, context.input) : raw,
      );
      if (!parsed.success) throw invalid();
      return parsed.data as z.input<O>;
    },
  });
}
const ticketResponse = z.object({
  ticket,
  audit: z.object({ id, ticket_id: id.optional() }).optional(),
});
const searchInput = z
  .strictObject({
    query: z.string().min(1).max(4096),
    page: z.int().min(1).max(1000).default(1),
    per_page: z.int().min(1).max(100).default(100),
    sort_by: z.enum(["created_at", "updated_at", "priority", "status", "ticket_type"]).optional(),
    sort_order: z.enum(["asc", "desc"]).optional(),
  })
  .refine(
    (input) => (input.page - 1) * input.per_page < 1000,
    "Search cannot page beyond 1000 results",
  );
const exportInput = z.union([
  z.strictObject({
    start_time: z.int().nonnegative(),
    per_page: z.int().min(1).max(1000).default(100),
    support_type_scope: z.enum(["all", "agent", "ai_agent"]).default("all"),
  }),
  z.strictObject({
    cursor: opaque,
    per_page: z.int().min(1).max(1000).default(100),
    support_type_scope: z.enum(["all", "agent", "ai_agent"]).default("all"),
  }),
]);
export const zendeskProvider: ProviderPackage = {
  id: "zendesk",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "zendesk.tickets.list",
      description: "List one cursor-paginated page of agent-visible tickets",
      input: z.strictObject({
        ...page,
        sort: z.enum(["id", "-id", "updated_at", "-updated_at", "status", "-status"]).default("id"),
      }),
      output: z.object({ tickets: z.array(ticket), meta }),
      example: { pageSize: 100, sort: "id" },
      path: (input) =>
        `/api/v2/tickets.json${cursorQuery(input)}&sort=${encodeURIComponent(input.sort)}`,
    }),
    operation({
      name: "zendesk.tickets.get",
      description: "Get one ticket and its updated_at concurrency timestamp",
      input: z.strictObject({ ticketId: id }),
      output: ticketResponse,
      example: { ticketId: 123 },
      path: (input) => `/api/v2/tickets/${input.ticketId}.json`,
    }),
    operation({
      name: "zendesk.tickets.comments",
      description: "Read one page of public/private comments visible to the connected role",
      input: z.strictObject({ ...page, ticketId: id }),
      output: z.object({
        comments: z.array(
          z.object({
            id,
            body: z.string().optional(),
            plain_body: z.string().optional(),
            public: z.boolean(),
            author_id: id,
            created_at: z.string(),
            attachments: z
              .array(z.object({ id, file_name: z.string(), size: z.number().optional() }))
              .optional(),
          }),
        ),
        meta,
      }),
      example: { ticketId: 123, pageSize: 100 },
      path: (input) => `/api/v2/tickets/${input.ticketId}/comments.json${cursorQuery(input)}`,
    }),
    operation({
      name: "zendesk.users.list",
      description: "List one cursor-paginated page of users visible to the connected agent",
      input: z.strictObject(page),
      output: z.object({ users: z.array(user), meta }),
      example: { pageSize: 100 },
      path: (input) => `/api/v2/users.json${cursorQuery(input)}&include_boundary_indicators=true`,
    }),
    operation({
      name: "zendesk.users.get",
      description: "Get a single visible Zendesk user",
      input: z.strictObject({ userId: id }),
      output: z.object({ user }),
      example: { userId: 123 },
      path: (input) => `/api/v2/users/${input.userId}.json`,
    }),
    operation({
      name: "zendesk.organizations.list",
      description: "List one cursor-paginated page of organizations",
      input: z.strictObject(page),
      output: z.object({ organizations: z.array(organization), meta }),
      example: { pageSize: 100 },
      path: (input) =>
        `/api/v2/organizations.json${cursorQuery(input)}&include_boundary_indicators=true`,
    }),
    operation({
      name: "zendesk.organizations.get",
      description: "Get a single visible Zendesk organization",
      input: z.strictObject({ organizationId: id }),
      output: z.object({ organization }),
      example: { organizationId: 123 },
      path: (input) => `/api/v2/organizations/${input.organizationId}.json`,
    }),
    operation({
      name: "zendesk.ticket-fields.list",
      description: "Read one cursor-paginated page of system/custom ticket field definitions",
      input: z.strictObject(page),
      output: z.object({
        ticket_fields: z.array(
          z.object({
            id,
            title: z.string(),
            type: z.string(),
            active: z.boolean().optional(),
            required: z.boolean().optional(),
            custom_field_options: z
              .array(z.object({ id, name: z.string(), value: z.string() }))
              .optional(),
          }),
        ),
        meta,
      }),
      example: { pageSize: 100 },
      path: (input) =>
        `/api/v2/ticket_fields.json${cursorQuery(input)}&include_boundary_indicators=true`,
    }),
    operation({
      name: "zendesk.search",
      description:
        "Read one bounded search page for tickets/users/organizations; maximum1000 search results",
      input: searchInput,
      output: z.strictObject({
        results: z.array(z.record(z.string(), z.json())),
        count: z.int().nonnegative(),
        nextPage: z.int().nullable(),
        limit_reached: z.boolean(),
      }),
      example: { query: "type:ticket status:open", page: 1, per_page: 100 },
      // A crossing logical page reads the final native 100-row window and projects its suffix.
      path: (input) =>
        `/api/v2/search.json${query(
          input.page * input.per_page > 1000 ? { ...input, page: 10, per_page: 100 } : input,
        )}`,
      project: (value, input) => {
        const parsed = z
          .object({
            results: z.array(z.record(z.string(), z.json())),
            count: z.int().nonnegative(),
            next_page: z.string().nullable(),
          })
          .safeParse(value);
        if (!parsed.success) throw invalid();
        const next = input.page + 1;
        return {
          results:
            input.page * input.per_page > 1000
              ? parsed.data.results.slice((input.page - 1) * input.per_page - 900)
              : parsed.data.results,
          count: parsed.data.count,
          nextPage: parsed.data.next_page && (next - 1) * input.per_page < 1000 ? next : null,
          limit_reached: parsed.data.count > 1000,
        };
      },
    }),
    operation({
      name: "zendesk.tickets.incremental",
      description:
        "Read one admin-only cursor incremental ticket export page with explicit lag and checkpoint",
      input: exportInput,
      output: z.object({
        tickets: z.array(ticket),
        after_cursor: z.string(),
        end_of_stream: z.boolean(),
      }),
      example: { start_time: 1577836800, per_page: 100 },
      path: (input) => {
        if ("start_time" in input && input.start_time >= Math.floor(Date.now() / 1000) - 60)
          throw new ServiceError(
            400,
            "invalid-input",
            "Incremental start_time must be more than one minute in the past",
            { upstream: "not-sent" },
          );
        return `/api/v2/incremental/tickets/cursor.json${query(input)}`;
      },
    }),
    operation({
      name: "zendesk.tickets.create",
      description:
        "Create one ticket with an explicitly public or private initial comment; ticket automation may notify",
      method: "POST",
      input: z.strictObject({
        ticket: z.strictObject({
          subject: z.string().min(1).max(1024),
          comment,
          requester_id: id.optional(),
          organization_id: id.optional(),
          priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
          custom_fields: z
            .array(z.strictObject({ id, value: z.json() }))
            .max(1000)
            .optional(),
        }),
      }),
      output: ticketResponse,
      example: {
        ticket: {
          subject: "Review report",
          comment: { body: "Internal report review requested.", public: false },
        },
      },
      path: () => "/api/v2/tickets.json",
      body: (input) => input,
    }),
    operation({
      name: "zendesk.tickets.update",
      description:
        "Conditionally update one ticket or add a comment using its last-read updated_at; never retry a conflict",
      method: "PUT",
      input: z.strictObject({
        ticketId: id,
        updated_stamp: z.iso.datetime({ offset: true }),
        ticket: updates,
      }),
      output: ticketResponse,
      example: {
        ticketId: 123,
        updated_stamp: "2026-01-01T00:00:00Z",
        ticket: { comment: { body: "Report reviewed.", public: false } },
      },
      path: (input) => `/api/v2/tickets/${input.ticketId}.json`,
      body: (input) => ({
        ticket: { ...input.ticket, updated_stamp: input.updated_stamp, safe_update: true },
      }),
      safeUpdate: true,
    }),
  ],
};
