import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const parameter = z.enum([
  "accounts:num_users",
  "accounts:num_suspended_users",
  "accounts:num_1day_logins",
  "accounts:num_7day_logins",
  "accounts:num_30day_logins",
]);
const options = z.strictObject({
  customerId: z.string().regex(/^C[A-Za-z0-9_-]{1,100}$/),
  parameters: z
    .array(parameter)
    .min(1)
    .max(5)
    .default(["accounts:num_users", "accounts:num_suspended_users", "accounts:num_1day_logins"]),
  applicationName: z.enum(["login", "admin", "drive", "token"]).default("login"),
  eventName: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/)
    .default("login_success"),
});
const token = z.string().min(1).max(8192);
const report = z.object({
  date: z.string(),
  entity: z.object({ customerId: z.string() }),
  parameters: z
    .array(z.object({ name: z.string(), intValue: z.string().regex(/^-?\d+$/) }))
    .max(100),
});
const activity = z.object({
  id: z.object({
    time: z.iso.datetime({ offset: true }),
    uniqueQualifier: z.string(),
    customerId: z.string(),
    applicationName: z.string(),
  }),
  events: z.array(z.object({ name: z.string(), type: z.string().optional() })).max(100),
});
function operation(audit: boolean) {
  const host = audit
    ? "https://admin.googleapis.com/admin/reports/v1/activity/users/all/applications"
    : "https://admin.googleapis.com/admin/reports/v1/usage/dates";
  const input = audit
    ? z
        .strictObject({
          startTime: z.iso.datetime({ offset: true }),
          endTime: z.iso.datetime({ offset: true }),
          maxResults: z.number().int().min(1).max(100).default(50),
          pageToken: token.optional(),
        })
        .refine(
          (v) =>
            Date.parse(v.startTime) < Date.parse(v.endTime) &&
            Date.parse(v.endTime) - Date.parse(v.startTime) <= 7 * 86400000,
          "Use an increasing window of at most seven days",
        )
    : z.strictObject({ date: z.iso.date(), pageToken: token.optional() });
  const wire = audit
    ? z.object({ items: z.array(activity).max(100).optional(), nextPageToken: token.optional() })
    : z.object({
        usageReports: z.array(report).max(100).optional(),
        nextPageToken: token.optional(),
        warnings: z
          .array(z.object({ code: z.string().optional() }))
          .max(100)
          .optional(),
      });
  return defineOperation({
    name: `google-workspace-reports.${audit ? "activities.list" : "customer.usage"}`,
    contractMajor: 1,
    description:
      "Read one fixed Google Workspace customer aggregate or fixed app/event activity metadata page, without actors, IP addresses, event payloads or user usage exports.",
    requirements: {
      apiHosts: [host],
      authentication: ["authorization_code"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    input,
    options,
    output: z.object({
      httpStatus: z.number().int(),
      result: wire,
      outcome: z.enum(["success", "partial"]),
    }),
    example: audit
      ? { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-02T00:00:00Z" }
      : { date: "2026-01-01" },
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams({ customerId: options.customerId });
      for (const [k, value] of Object.entries(v))
        if (k !== "date" && value !== undefined) q.set(k, String(value));
      if (audit) q.set("eventName", options.eventName);
      else q.set("parameters", options.parameters.join(","));
      const response = await upstream.request({
        host,
        path: `/${audit ? options.applicationName : v.date}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = wire.safeParse(await readProviderJson(response, "GoogleWorkspaceReports"));
      if (!parsed.success)
        throw new ServiceError(
          502,
          "google-workspace-reports-invalid-response",
          "Google returned unexpected bounded reporting metadata",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data as {
        items?: z.output<typeof activity>[];
        usageReports?: z.output<typeof report>[];
        nextPageToken?: string;
        warnings?: { code?: string }[];
      };
      if (r.nextPageToken && r.nextPageToken === v.pageToken)
        throw new ServiceError(
          502,
          "google-workspace-reports-nonadvancing-page",
          "Google repeated the reporting page token",
          { upstream: "may-have-been-sent" },
        );
      if (audit) {
        if (
          (r.items?.length ?? 0) > Number(v.maxResults) ||
          r.items?.some(
            (a) =>
              a.id.customerId !== options.customerId ||
              a.id.applicationName !== options.applicationName ||
              Date.parse(a.id.time) < Date.parse(String(v.startTime)) ||
              Date.parse(a.id.time) > Date.parse(String(v.endTime)) ||
              !a.events.some((e) => e.name === options.eventName),
          )
        )
          throw new ServiceError(
            502,
            "google-workspace-reports-binding-mismatch",
            "Google returned another customer or application",
            { upstream: "may-have-been-sent" },
          );
        for (const a of r.items ?? [])
          a.events = a.events.filter((e) => e.name === options.eventName);
      } else {
        for (const u of r.usageReports ?? []) {
          if (u.entity.customerId !== options.customerId || u.date !== v.date)
            throw new ServiceError(
              502,
              "google-workspace-reports-binding-mismatch",
              "Google returned another customer or report date",
              { upstream: "may-have-been-sent" },
            );
          u.parameters = u.parameters.filter((p) =>
            options.parameters.includes(p.name as z.output<typeof parameter>),
          );
        }
        for (const w of r.warnings ?? [])
          w.code =
            w.code &&
            ["PARTIAL_DATA_AVAILABLE", "DATA_NOT_AVAILABLE", "REPORTS_NOT_AVAILABLE"].includes(
              w.code,
            )
              ? w.code
              : "UNKNOWN";
      }
      return {
        httpStatus: response.status,
        result: parsed.data,
        outcome: r.warnings?.length ? ("partial" as const) : ("success" as const),
      };
    },
  });
}
export const googleWorkspaceReportsProvider: ProviderPackage = {
  id: "google-workspace-reports",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
