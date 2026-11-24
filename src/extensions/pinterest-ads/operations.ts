import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.pinterest.com/v5";
const id = z.string().regex(/^\d{1,18}$/);
const options = z.strictObject({ adAccountId: id });
const page = z.strictObject({
  pageSize: z.int().min(1).max(100).default(20),
  bookmark: z.string().min(1).max(20000).optional(),
});
const account = z.object({
  id,
  name: z.string().optional(),
  currency: z.string(),
  country: z.string().optional(),
  time_zone: z.string().optional(),
  permissions: z.array(z.string()).optional(),
});
const campaign = z.object({
  id,
  ad_account_id: id,
  name: z.string().optional(),
  status: z.string().optional(),
  objective_type: z.string().optional(),
  created_time: z.int().nullish(),
  updated_time: z.int().nullish(),
  daily_spend_cap: z.int().nullish(),
  lifetime_spend_cap: z.int().nullish(),
});
const micro = z.union([z.int(), z.string().regex(/^-?\d+$/)]).nullish();
const count = z.union([z.int().nonnegative(), z.string().regex(/^\d+$/)]).nullish();
const metrics = {
  DATE: z.iso.date().nullish(),
  SPEND_IN_MICRO_DOLLAR: micro,
  PAID_IMPRESSION: count,
  TOTAL_CLICKTHROUGH: count,
  TOTAL_CONVERSIONS: z
    .union([z.number().nonnegative().finite(), z.string().regex(/^\d+(?:\.\d+)?$/)])
    .nullish(),
  CTR: z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/)]).nullish(),
};
const accountMetrics = z.object({ AD_ACCOUNT_ID: id, ...metrics });
const campaignMetrics = z.object({ CAMPAIGN_ID: id, AD_ACCOUNT_ID: id.optional(), ...metrics });
const windows = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(7),
  z.literal(14),
  z.literal(30),
  z.literal(60),
]);
const analyticsFields = {
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  granularity: z.enum(["DAY", "TOTAL"]).default("DAY"),
  clickWindowDays: windows.default(30),
  engagementWindowDays: windows.default(30),
  viewWindowDays: windows.default(1),
  conversionReportTime: z
    .enum(["TIME_OF_AD_ACTION", "TIME_OF_CONVERSION"])
    .default("TIME_OF_AD_ACTION"),
  reportingTimezone: z
    .enum(["PINTEREST_TIME_ZONE", "AD_ACCOUNT_TIME_ZONE"])
    .default("PINTEREST_TIME_ZONE"),
};
function range(i: { startDate: string; endDate: string }) {
  const d = Date.parse(i.endDate) - Date.parse(i.startDate);
  return d >= 0 && d < 31 * 86400000;
}
const requirements = {
  authentication: ["static", "authorization_code"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
  apiHosts: [host],
};
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Pinterest Ads account/analytics response",
    { upstream: "may-have-been-sent" },
  );
}
function list<O extends z.ZodType>(entity: "accounts" | "campaigns", row: O) {
  const output = z.object({ items: z.array(row).max(100), bookmark: z.string().nullable() });
  return defineOperation({
    name: `pinterest-ads.${entity}.list`,
    contractMajor: 1,
    description:
      "Read one account-scoped Pinterest Ads metadata page without owner/contact or creative payloads; return opaque bookmark only.",
    requirements,
    options: entity === "accounts" ? z.strictObject({}) : options,
    input: page,
    output,
    example: { pageSize: 20 },
    async run(ctx) {
      const adAccount = (ctx.options as { adAccountId?: string }).adAccountId;
      const i = ctx.input;
      const q = new URLSearchParams({
        page_size: String(i.pageSize),
        ...(i.bookmark ? { bookmark: i.bookmark } : {}),
        ...(entity === "accounts"
          ? { include_shared_accounts: "true" }
          : { order: "ASCENDING", entity_statuses: "ACTIVE,PAUSED,ARCHIVED" }),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `${entity === "accounts" ? "/ad_accounts" : `/ad_accounts/${adAccount}/campaigns`}?${q}`,
          method: "GET",
        }),
      );
      const p = z
        .object({ items: z.array(row).max(100), bookmark: z.string().max(20000).nullish() })
        .safeParse(raw);
      if (
        !p.success ||
        p.data.items.length > i.pageSize ||
        (entity === "campaigns" &&
          p.data.items.some((c) => (c as { ad_account_id: string }).ad_account_id !== adAccount))
      )
        throw invalid();
      return { items: p.data.items, bookmark: p.data.bookmark || null } as z.input<typeof output>;
    },
  });
}
function analytics<O extends z.ZodObject>(entity: "account" | "campaign", row: O) {
  const input = z
    .strictObject({
      ...analyticsFields,
      ...(entity === "campaign" ? { campaignIds: z.array(id).min(1).max(10) } : {}),
    })
    .refine(range);
  const output = z.object({
    data: z.array(row).max(310),
    requestedAttribution: z.object({
      clickWindowDays: windows,
      engagementWindowDays: windows,
      viewWindowDays: windows,
      conversionReportTime: z.string(),
      reportingTimezone: z.string(),
    }),
  });
  return defineOperation({
    name: `pinterest-ads.${entity}-analytics.query`,
    contractMajor: 1,
    description:
      "Read bounded daily/total Pinterest Ads metrics with explicit attribution/timezone request context, retaining native micro-currency and missing fields; no async export URL.",
    requirements,
    options,
    input,
    output,
    example: {
      startDate: "2026-11-01",
      endDate: "2026-11-07",
      ...(entity === "campaign" ? { campaignIds: ["123456789"] } : {}),
    },
    async run(ctx) {
      const i = ctx.input;
      const campaignIds = (i as { campaignIds?: string[] }).campaignIds;
      const q = new URLSearchParams({
        start_date: i.startDate,
        end_date: i.endDate,
        granularity: i.granularity,
        columns: Object.keys(row.shape)
          .filter((k) => k !== "DATE")
          .join(","),
        click_window_days: String(i.clickWindowDays),
        engagement_window_days: String(i.engagementWindowDays),
        view_window_days: String(i.viewWindowDays),
        conversion_report_time: i.conversionReportTime,
        reporting_timezone: i.reportingTimezone,
        ...(campaignIds
          ? { campaign_ids: campaignIds.join(","), aggregate_report_rows: "false" }
          : {}),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `/ad_accounts/${ctx.options.adAccountId}/${entity === "campaign" ? "campaigns/" : ""}analytics?${q}`,
          method: "GET",
        }),
      );
      const p = z.array(row).max(310).safeParse(raw);
      if (
        !p.success ||
        p.data.length > (entity === "account" ? 31 : 310) ||
        p.data.some((r) => {
          const v = r as { AD_ACCOUNT_ID?: string; CAMPAIGN_ID?: string; DATE?: string | null };
          return (
            (v.AD_ACCOUNT_ID !== undefined && v.AD_ACCOUNT_ID !== ctx.options.adAccountId) ||
            (campaignIds && !campaignIds.includes(v.CAMPAIGN_ID!)) ||
            (v.DATE !== undefined &&
              v.DATE !== null &&
              (v.DATE < i.startDate || v.DATE > i.endDate))
          );
        })
      )
        throw invalid();
      return {
        data: p.data,
        requestedAttribution: {
          clickWindowDays: i.clickWindowDays,
          engagementWindowDays: i.engagementWindowDays,
          viewWindowDays: i.viewWindowDays,
          conversionReportTime: i.conversionReportTime,
          reportingTimezone: i.reportingTimezone,
        },
      } as z.input<typeof output>;
    },
  });
}
export const pinterestadsProvider: ProviderPackage = {
  id: "pinterest-ads",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    list("accounts", account),
    list("campaigns", campaign),
    analytics("account", accountMetrics),
    analytics("campaign", campaignMetrics),
  ],
};
