import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderOperation } from "../provider.ts";

const auditHost = "https://api.slack.com/audit/v1";
const scimHost = "https://api.slack.com/scim/v2";
const statusHost = "https://slack-status.com/api/v2.0.0";
const webHost = "https://slack.com/api";
const object = z.record(z.string(), z.json());
const cursor = z.string().max(4096).optional();
const metadata = z.object({ next_cursor: z.string() }).catchall(z.json()).optional();
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const empty = z.strictObject({});
const errors = [
  "slack-http-error",
  "slack-rate-limited",
  "slack-api-error",
  "slack-invalid-response",
  "slack-response-too-large",
];

/** REST envelopes differ from Web API's `ok`; validate each endpoint after bounded parsing. */
async function read(
  context: ProviderContext,
  host: string,
  path: string,
  form?: URLSearchParams,
): Promise<unknown> {
  const response = await context.upstream.request({
    host,
    path,
    method: form ? "POST" : "GET",
    headers: [
      ["accept", "application/json"],
      ...(form ? [["content-type", "application/x-www-form-urlencoded"] as [string, string]] : []),
    ],
    ...(form ? { body: form.toString() } : {}),
  });
  const result = await readProviderJson(response, "Slack");
  if (result && typeof result === "object" && "ok" in result && result.ok === false)
    throw new ServiceError(502, "slack-api-error", "Slack refused the request", {
      upstream: "may-have-been-sent",
    });
  return result;
}

function invalidResponse() {
  return new ServiceError(
    502,
    "slack-invalid-response",
    "Slack returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}

function parameters(input: Record<string, unknown>): URLSearchParams {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(input))
    if (value !== undefined)
      result.set(key, Array.isArray(value) ? value.join(",") : String(value));
  return result;
}

function endpoint<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  host: string;
  path: string | ((input: z.output<I>) => string);
  input: I;
  output: O;
  example: z.JSONType;
  form?: boolean;
  anonymous?: boolean;
}) {
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: {
      apiHosts: [config.host],
      connection: !config.anonymous,
      ...(config.anonymous ? { authentication: ["none" as const] } : {}),
    },
    options: empty,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const path = typeof config.path === "function" ? config.path(context.input) : config.path;
      const query =
        typeof config.path === "function"
          ? new URLSearchParams()
          : parameters(context.input as Record<string, unknown>);
      const result = await read(
        context,
        config.host,
        `${path}${!config.form && query.size ? `?${query}` : ""}`,
        config.form ? query : undefined,
      );
      const parsed = config.output.safeParse(result);
      if (!parsed.success) throw invalidResponse();
      return result as z.input<O>;
    },
  });
}

const scimPage = z
  .object({
    schemas: z.array(z.string()),
    Resources: z.array(object),
    totalResults: z.number().int().nonnegative(),
    startIndex: z.number().int().positive(),
    itemsPerPage: z.number().int().nonnegative(),
  })
  .catchall(z.json());
const scimInput = z.strictObject({
  startIndex: z.number().int().positive().default(1),
  count: z.number().int().min(1).max(1000).default(100),
  filter: z.string().max(4096).optional(),
});
const legalPage = { cursor, limit: z.number().int().min(1).max(1000).default(100) };

export const slackEnterpriseOperations: readonly ProviderOperation[] = [
  endpoint({
    name: "slack.audit.logs.list",
    host: auditHost,
    path: "/logs",
    description:
      "Read one Audit Logs page. Requires an Enterprise org-owner user token with auditlogs:read.",
    input: z
      .strictObject({
        cursor,
        limit: z.number().int().min(1).max(9999).default(100),
        oldest: z.number().int().nonnegative().optional(),
        latest: z.number().int().nonnegative().optional(),
        action: z
          .array(z.string().regex(/^[a-z0-9_]+$/))
          .min(1)
          .max(30)
          .optional(),
        actor: id.optional(),
        entity: id.optional(),
      })
      .refine(
        (value) =>
          value.oldest === undefined || value.latest === undefined || value.oldest <= value.latest,
        "oldest must not exceed latest",
      ),
    output: z.object({ entries: z.array(object), response_metadata: metadata }).catchall(z.json()),
    example: { limit: 100, action: ["user_login"] },
  }),
  ...(["users", "groups"] as const).flatMap((resource) => {
    const path = resource === "users" ? "/Users" : "/Groups";
    return [
      endpoint({
        name: `slack.scim.${resource}.list`,
        host: scimHost,
        path,
        input: scimInput,
        output: scimPage,
        example: { startIndex: 1, count: 100 },
        description: `Read one SCIM 2.0 ${resource} page. Requires admin scope and an eligible Business+ or Enterprise installation.`,
      }),
      endpoint({
        name: `slack.scim.${resource}.get`,
        host: scimHost,
        path: (input: { id: string }) => `${path}/${encodeURIComponent(input.id)}`,
        input: z.strictObject({ id }),
        output: z.object({ id: z.string(), schemas: z.array(z.string()) }).catchall(z.json()),
        example: { id: resource === "users" ? "U123" : "S123" },
        description: `Read one SCIM 2.0 ${resource === "users" ? "user" : "group"} resource. Requires admin scope and an eligible installation.`,
      }),
    ];
  }),
  endpoint({
    name: "slack.status.current",
    host: statusHost,
    path: "/current",
    anonymous: true,
    input: empty,
    output: z.object({ status: z.string(), active_incidents: z.array(object) }).catchall(z.json()),
    example: {},
    description: "Read Slack's public current status without provider credentials.",
  }),
  endpoint({
    name: "slack.status.history",
    host: statusHost,
    path: "/history",
    anonymous: true,
    input: empty,
    output: z.array(object),
    example: {},
    description:
      "Read Slack's public incident history as one bounded response without provider credentials.",
  }),
  endpoint({
    name: "slack.legal-hold.policies.list",
    host: webHost,
    path: "/admin.legalHold.policies.list",
    form: true,
    input: z.strictObject({ ...legalPage, status: z.enum(["ACTIVE", "RELEASED"]).optional() }),
    output: z
      .object({ ok: z.literal(true), policies: z.array(object), response_metadata: metadata })
      .catchall(z.json()),
    example: { limit: 100 },
    description:
      "Read one Legal Holds policy page. Requires Enterprise org access and admin.legal_holds:read.",
  }),
  endpoint({
    name: "slack.legal-hold.policies.info",
    host: webHost,
    path: "/admin.legalHold.policies.info",
    form: true,
    input: z.strictObject({ policy_id: id }),
    output: z.object({ ok: z.literal(true), policy: object }).catchall(z.json()),
    example: { policy_id: "H123" },
    description:
      "Read one Legal Holds policy. Requires Enterprise org access and admin.legal_holds:read.",
  }),
  endpoint({
    name: "slack.legal-hold.entities.list",
    host: webHost,
    path: "/admin.legalHold.entities.list",
    form: true,
    input: z.strictObject({ policy_id: id, ...legalPage, include_deleted: z.boolean().optional() }),
    output: z
      .object({ ok: z.literal(true), entities: z.array(object), response_metadata: metadata })
      .catchall(z.json()),
    example: { policy_id: "H123", limit: 100 },
    description:
      "Read one Legal Holds custodian page. Requires Enterprise org access and admin.legal_holds:read.",
  }),
];
