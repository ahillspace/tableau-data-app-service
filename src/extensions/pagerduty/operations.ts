import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const pagerdutyRegions = {
  us: "https://api.pagerduty.com",
  eu: "https://api.eu.pagerduty.com",
} as const;
const options = z.strictObject({ region: z.enum(["us", "eu"]).default("us") });
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const text = z.string().max(1024);
const ids = z.array(id).min(1).max(100);
const timestamp = z.iso.datetime({ offset: true });
const paging = {
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).max(9999).default(0),
  total: z.boolean().default(false),
};
const pageBound = (v: { limit: number; offset: number }) => v.limit + v.offset <= 10000;
const ordered = (a: string, b: string, maxDays: number) =>
  Date.parse(a) < Date.parse(b) && Date.parse(b) - Date.parse(a) <= maxDays * 86400000;
const ref = z.object({ id, type: z.string(), summary: z.string().optional() });
const service = z.object({
  id,
  name: z.string(),
  status: z.string(),
  created_at: timestamp.optional(),
  teams: z.array(ref).optional(),
  escalation_policy: ref.optional(),
});
const team = z.object({ id, name: z.string(), description: z.string().nullable().optional() });
const incident = z.object({
  id,
  title: z.string(),
  incident_number: z.number().int(),
  status: z.enum(["triggered", "acknowledged", "resolved"]),
  created_at: timestamp,
  updated_at: timestamp.optional(),
  resolved_at: timestamp.nullable().optional(),
  last_status_change_at: timestamp.optional(),
  urgency: z.string().optional(),
  service: ref,
  teams: z.array(ref).optional(),
  priority: ref.nullable().optional(),
  alert_counts: z
    .object({ all: z.number().int(), triggered: z.number().int(), resolved: z.number().int() })
    .optional(),
});
const log = z.object({
  id,
  type: z.string(),
  created_at: timestamp,
  incident: ref.optional(),
  teams: z.array(ref).optional(),
});
const page = {
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().nonnegative(),
  more: z.boolean(),
  total: z.number().int().nonnegative().nullable().optional(),
};
function list<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  path: (input: z.output<I>) => string,
  input: I,
  key: string,
  item: O,
  example: z.JSONType,
  description: string,
) {
  const envelope = z.object({ ...page, [key]: z.array(item) });
  return defineOperation({
    name: `pagerduty.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result: envelope,
      nextOffset: z.number().int().nullable(),
      paginationBlocked: z.boolean(),
    }),
    example,
    errors: [
      "pagerduty-http-error",
      "pagerduty-rate-limited",
      "pagerduty-invalid-response",
      "pagerduty-response-too-large",
    ],
    async run({ upstream, input, options }) {
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (k === "incidentId" || v === undefined) continue;
        if (Array.isArray(v)) for (const value of v) query.append(`${k}[]`, String(value));
        else query.set(k, String(v));
      }
      const response = await upstream.request({
        method: "GET",
        host: pagerdutyRegions[options.region],
        path: `${path(input)}?${query}`,
        headers: [["accept", "application/vnd.pagerduty+json;version=2"]],
      });
      const body = await readProviderJson(response, "PagerDuty");
      const parsed = envelope.safeParse(body);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "pagerduty-invalid-response",
          "PagerDuty returned an unexpected page",
          { upstream: "may-have-been-sent" },
        );
      const p = parsed.data;
      const next = p.offset + p.limit;
      return {
        httpStatus: response.status,
        result: p,
        nextOffset: p.more && next + p.limit <= 10000 ? next : null,
        paginationBlocked: p.more && next + p.limit > 10000,
      };
    },
  });
}
const analyticsInput = z.strictObject({
  filters: z
    .strictObject({
      created_at_start: timestamp,
      created_at_end: timestamp,
      service_ids: ids.optional(),
      team_ids: ids.optional(),
      urgency: z.enum(["high", "low"]).optional(),
      major: z.boolean().optional(),
    })
    .refine(
      (v) => ordered(v.created_at_start, v.created_at_end, 365),
      "Use an ordered range of at most 365 days",
    )
    .refine(
      (v) => v.service_ids !== undefined || v.team_ids !== undefined,
      "Specify services or teams for user/OAuth tokens",
    ),
  aggregate_unit: z.enum(["day", "week", "month"]).optional(),
  time_zone: z.string().min(1).max(100).default("Etc/UTC"),
});
const metrics = z
  .object({
    range_start: z.string().optional(),
    total_incident_count: z.number().nonnegative().optional(),
    mean_seconds_to_first_ack: z.number().nonnegative().nullable().optional(),
    mean_seconds_to_resolve: z.number().nonnegative().nullable().optional(),
  })
  .catchall(z.number().finite().nullable().or(z.string()));
const analyticsResult = z.object({
  data: z.array(metrics),
  aggregate_unit: z.string().nullable().optional(),
  time_zone: z.string().optional(),
  filters: z.record(z.string(), z.json()).optional(),
});
export const pagerdutyProvider: ProviderPackage = {
  id: "pagerduty",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    list(
      "services.list",
      () => "/services",
      z
        .strictObject({
          ...paging,
          query: text.optional(),
          team_ids: ids.optional(),
          include: z
            .array(z.enum(["teams", "escalation_policies"]))
            .max(2)
            .optional(),
        })
        .refine(pageBound, "offset + limit cannot exceed 10000"),
      "services",
      service,
      {},
      "List one page of service metadata; omit integrations and service configuration.",
    ),
    list(
      "teams.list",
      () => "/teams",
      z
        .strictObject({ ...paging, query: text.optional() })
        .refine(pageBound, "offset + limit cannot exceed 10000"),
      "teams",
      team,
      {},
      "List one page of team metadata without members or contact details.",
    ),
    list(
      "incidents.list",
      () => "/incidents",
      z
        .strictObject({
          ...paging,
          since: timestamp,
          until: timestamp,
          service_ids: ids.optional(),
          team_ids: ids.optional(),
          statuses: z
            .array(z.enum(["triggered", "acknowledged", "resolved"]))
            .min(1)
            .max(3)
            .optional(),
          urgencies: z
            .array(z.enum(["high", "low"]))
            .max(2)
            .optional(),
          sort_by: z
            .enum([
              "created_at:asc",
              "created_at:desc",
              "incident_number:asc",
              "incident_number:desc",
            ])
            .default("created_at:desc"),
          include: z
            .array(z.enum(["teams", "priorities", "services"]))
            .max(3)
            .optional(),
        })
        .refine(pageBound, "offset + limit cannot exceed 10000")
        .refine((v) => ordered(v.since, v.until, 180), "Use an ordered range of at most 180 days"),
      "incidents",
      incident,
      { since: "2026-01-01T00:00:00Z", until: "2026-01-08T00:00:00Z" },
      "List one page of incident reporting metadata in an explicit bounded time range.",
    ),
    list(
      "incidents.logs.list",
      (v) => `/incidents/${v.incidentId}/log_entries`,
      z
        .strictObject({
          ...paging,
          incidentId: id,
          since: timestamp.optional(),
          until: timestamp.optional(),
          is_overview: z.boolean().default(true),
        })
        .refine(pageBound, "offset + limit cannot exceed 10000"),
      "log_entries",
      log,
      { incidentId: "PT4KHLK" },
      "Read incident log type/time metadata; omit channel payloads, notes, agent identities and event details.",
    ),
    defineOperation({
      name: "pagerduty.analytics.incidents",
      contractMajor: 1,
      description:
        "Read aggregated incident metrics using a non-mutating POST query; plan/access prerequisites and processing delay apply.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: analyticsInput,
      output: z.object({ httpStatus: z.number().int(), result: analyticsResult }),
      example: {
        filters: {
          created_at_start: "2026-01-01T00:00:00Z",
          created_at_end: "2026-01-08T00:00:00Z",
          service_ids: ["PIJ90N7"],
        },
        aggregate_unit: "day",
      },
      async run({ upstream, input, options }) {
        const response = await upstream.request({
          method: "POST",
          host: pagerdutyRegions[options.region],
          path: "/analytics/metrics/incidents/all",
          headers: [
            ["accept", "application/vnd.pagerduty+json;version=2"],
            ["content-type", "application/json"],
          ],
          body: JSON.stringify(input),
        });
        const body = await readProviderJson(response, "PagerDuty");
        const parsed = analyticsResult.safeParse(body);
        if (!parsed.success)
          throw new ServiceError(
            502,
            "pagerduty-invalid-response",
            "PagerDuty returned unexpected analytics",
            { upstream: "may-have-been-sent" },
          );
        return { httpStatus: response.status, result: parsed.data };
      },
    }),
  ],
};
