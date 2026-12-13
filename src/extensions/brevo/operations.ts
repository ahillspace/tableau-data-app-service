import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.brevo.com/v3";
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const options = z.strictObject({});
const tag = z.string().min(1).max(255);
const dates = { startDate: z.iso.date(), endDate: z.iso.date(), tag: tag.optional() };
const ordered = (a: string, b: string, max: number) =>
  Date.parse(a) <= Date.parse(b) && Date.parse(b) - Date.parse(a) < max * 86400000;
const counters = z.record(z.string(), z.number().finite().nonnegative());
const campaign = z.object({
  id,
  name: z.string(),
  status: z.string(),
  type: z.enum(["classic", "trigger"]),
  createdAt: z.string().optional(),
  modifiedAt: z.string().optional(),
  scheduledAt: z.string().optional(),
  sentDate: z.string().optional(),
  statistics: z.object({ globalStats: counters.optional() }).optional(),
});
const reportCounters = {
  blocked: z.number().int().nonnegative().optional(),
  clicks: z.number().int().nonnegative().optional(),
  delivered: z.number().int().nonnegative().optional(),
  hardBounces: z.number().int().nonnegative().optional(),
  invalid: z.number().int().nonnegative().optional(),
  opens: z.number().int().nonnegative().optional(),
  requests: z.number().int().nonnegative().optional(),
  softBounces: z.number().int().nonnegative().optional(),
  spamReports: z.number().int().nonnegative().optional(),
  uniqueClicks: z.number().int().nonnegative().optional(),
  uniqueOpens: z.number().int().nonnegative().optional(),
  unsubscribed: z.number().int().nonnegative().optional(),
};
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  result: O,
  request: (v: z.output<I>) => { path: string; query: Record<string, unknown> },
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `brevo.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    requiredApiHosts: () => [host],
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextOffset: z.number().int().nullable(),
    }),
    example,
    errors: [
      "brevo-http-error",
      "brevo-rate-limited",
      "brevo-invalid-response",
      "brevo-response-too-large",
    ],
    async run({ upstream, input }) {
      const req = request(input);
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(req.query)) if (v !== undefined) q.set(k, String(v));
      const response = await upstream.request({
        method: "GET",
        host,
        path: `${req.path}?${q}`,
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "Brevo");
      const parsed = result.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "brevo-invalid-response",
          "Brevo returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      const p = input as { limit?: number; offset?: number; campaignId?: number };
      if (p.campaignId !== undefined && (parsed.data as { id?: number }).id !== p.campaignId)
        throw new ServiceError(
          502,
          "brevo-invalid-response",
          "Brevo returned unexpected campaign identity",
          { upstream: "may-have-been-sent" },
        );
      const data = parsed.data as { campaigns?: unknown[]; reports?: unknown[]; count?: number };
      const rows = data.campaigns ?? data.reports;
      if (rows && p.limit !== undefined && rows.length > p.limit)
        throw new ServiceError(
          502,
          "brevo-invalid-response",
          "Brevo exceeded the requested page bound",
          { upstream: "may-have-been-sent" },
        );
      const next =
        rows && p.limit !== undefined && p.offset !== undefined && rows.length === p.limit
          ? p.offset + p.limit
          : null;
      return {
        httpStatus: response.status,
        result: parsed.data,
        nextOffset: next !== null && data.count !== undefined && next >= data.count ? null : next,
      };
    },
  });
}
export const brevoProvider: ProviderPackage = {
  id: "brevo",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "campaigns.list",
      z
        .strictObject({
          startDate: z.iso.datetime({ offset: true }),
          endDate: z.iso.datetime({ offset: true }),
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).max(1000000).default(0),
          sort: z.enum(["asc", "desc"]).default("desc"),
        })
        .refine(
          (v) => ordered(v.startDate, v.endDate, 730),
          "Use an ordered sent-campaign range shorter than two years",
        ),
      z.object({ campaigns: z.array(campaign), count: z.number().int().nonnegative().optional() }),
      (v) => ({
        path: "/emailCampaigns",
        query: { ...v, status: "sent", statistics: "globalStats", excludeHtmlContent: true },
      }),
      { startDate: "2026-01-01T00:00:00Z", endDate: "2026-01-08T00:00:00Z" },
      "Read one page of sent campaign metadata and global counters within explicit sent-time bounds; list statistics cover recent events only.",
    ),
    operation(
      "campaigns.report",
      z.strictObject({ campaignId: id }),
      campaign,
      (v) => ({
        path: `/emailCampaigns/${v.campaignId}`,
        query: { statistics: "globalStats", excludeHtmlContent: true },
      }),
      { campaignId: 12 },
      "Read one campaign global report while excluding HTML and projecting away sender, recipients, subject, content and link statistics.",
    ),
    operation(
      "transactional.aggregate",
      z
        .strictObject(dates)
        .refine(
          (v) => ordered(v.startDate, v.endDate, 90),
          "Use an ordered window of at most 90 inclusive days",
        ),
      z
        .object({ ...reportCounters, range: z.string().optional() })
        .refine((v) => Object.keys(v).length > 0, "Report must contain aggregate evidence"),
      (v) => ({ path: "/smtp/statistics/aggregatedReport", query: v }),
      { startDate: "2026-01-01", endDate: "2026-01-07" },
      "Read transactional email aggregate counters over an explicit calendar window, optionally restricted by tag; no event/address payloads.",
    ),
    operation(
      "transactional.daily",
      z
        .strictObject({
          ...dates,
          limit: z.number().int().min(1).max(30).default(10),
          offset: z.number().int().min(0).max(1000000).default(0),
          sort: z.enum(["asc", "desc"]).default("asc"),
        })
        .refine(
          (v) => ordered(v.startDate, v.endDate, 30),
          "Use an ordered window of at most 30 inclusive days",
        ),
      z.object({ reports: z.array(z.object({ ...reportCounters, date: z.iso.date() })) }),
      (v) => ({ path: "/smtp/statistics/reports", query: v }),
      { startDate: "2026-01-01", endDate: "2026-01-07" },
      "Read one page of daily transactional counters preserving provider dates, separate from campaign reporting.",
    ),
  ],
};
