import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";
export const metaMarketingVersion = "v27.0";
const host = `https://graph.facebook.com/${metaMarketingVersion}`;
const accountId = z.string().regex(/^\d{1,30}$/);
const options = z.strictObject({ adAccountId: accountId });
const paging = {
  limit: z.int().min(1).max(100).default(20),
  after: z.string().min(1).max(20000).optional(),
};
const account = z.object({
  id: z.string(),
  account_id: accountId,
  name: z.string().optional(),
  currency: z.string(),
  timezone_name: z.string().optional(),
  account_status: z.int().optional(),
});
const campaign = z.object({
  id: z.string(),
  account_id: accountId,
  name: z.string().optional(),
  status: z.string().optional(),
  effective_status: z.string().optional(),
  objective: z.string().optional(),
  created_time: z.string().optional(),
  updated_time: z.string().optional(),
});
const insight = z.object({
  account_id: accountId,
  account_currency: z.string().optional(),
  account_name: z.string().optional(),
  campaign_id: z.string().optional(),
  campaign_name: z.string().optional(),
  date_start: z.iso.date(),
  date_stop: z.iso.date(),
  spend: z
    .string()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .optional(),
  impressions: z.string().regex(/^\d+$/).optional(),
  clicks: z.string().regex(/^\d+$/).optional(),
  reach: z.string().regex(/^\d+$/).optional(),
  actions: z.array(z.object({ action_type: z.string(), value: z.string() })).optional(),
  action_values: z.array(z.object({ action_type: z.string(), value: z.string() })).optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Meta account/report response",
    { upstream: "may-have-been-sent" },
  );
}
function list<I extends z.ZodType, O extends z.ZodObject>(c: {
  name: string;
  input: I;
  row: O;
  example: z.JSONType;
  path(i: z.output<I>, account: string): string;
  query?(i: z.output<I>): Record<string, string>;
  accountBound?: boolean;
  valid?(row: z.output<O>, input: z.output<I>): boolean;
}) {
  const output = z.object({ data: z.array(c.row).max(100), after: z.string().nullable() });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one fixed-version Meta account/report page; preserve decimal/currency/action metadata and return opaque cursor only, never token-bearing paging URLs.",
    requirements: {
      authentication: ["static", "authorization_code"],
      credentialPlacements: ["bearer", "meta-app-secret-proof"],
      connection: true,
      apiHosts: [host],
    },
    options: c.accountBound ? options : z.strictObject({}),
    input: c.input,
    output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const boundAccount = (ctx.options as { adAccountId?: string }).adAccountId ?? "";
      const i = ctx.input as { limit: number; after?: string };
      const fields = Object.keys(c.row.shape).join(",");
      const q = new URLSearchParams({
        fields,
        limit: String(i.limit),
        ...(i.after ? { after: i.after } : {}),
        ...c.query?.(ctx.input),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `${c.path(ctx.input, boundAccount)}?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = z
        .object({
          data: z.array(c.row).max(100),
          paging: z
            .object({
              cursors: z.object({ after: z.string().min(1).max(20000).optional() }).optional(),
              next: z.string().optional(),
            })
            .optional(),
        })
        .safeParse(raw);
      if (
        !p.success ||
        p.data.data.length > i.limit ||
        (c.valid && p.data.data.some((row) => !c.valid!(row, ctx.input))) ||
        (c.accountBound &&
          p.data.data.some((r) => (r as { account_id: string }).account_id !== boundAccount)) ||
        (p.data.paging?.next && !p.data.paging.cursors?.after)
      )
        throw invalid();
      return {
        data: p.data.data,
        after: p.data.paging?.next ? p.data.paging.cursors!.after! : null,
      } as z.input<typeof output>;
    },
  });
}
export const metamarketingProvider: ProviderPackage = {
  id: "meta-marketing",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    list({
      name: "meta-marketing.accounts.list",
      input: z.strictObject(paging),
      row: account,
      example: { limit: 20 },
      path: () => "/me/adaccounts",
    }),
    list({
      name: "meta-marketing.campaigns.list",
      input: z.strictObject(paging),
      row: campaign,
      example: { limit: 20 },
      path: (_, account) => `/act_${account}/campaigns`,
      accountBound: true,
    }),
    list({
      name: "meta-marketing.insights.query",
      input: z
        .strictObject({
          ...paging,
          since: z.iso.date(),
          until: z.iso.date(),
          level: z.enum(["account", "campaign"]).default("account"),
          granularity: z.enum(["day", "total"]).default("day"),
        })
        .refine((i) => {
          const d = Date.parse(i.until) - Date.parse(i.since);
          return d >= 0 && d < 31 * 86400000;
        }),
      row: insight,
      example: { since: "2026-11-01", until: "2026-11-07", level: "account", limit: 20 },
      path: (_, account) => `/act_${account}/insights`,
      query: (i) => ({
        fields: Object.keys(insight.shape)
          .filter((k) => i.level === "campaign" || !k.startsWith("campaign_"))
          .join(","),
        time_range: JSON.stringify({ since: i.since, until: i.until }),
        level: i.level,
        time_increment: i.granularity === "day" ? "1" : "all_days",
      }),
      accountBound: true,
      valid: (row, i) =>
        row.date_start >= i.since && row.date_stop <= i.until && row.date_start <= row.date_stop,
    }),
  ],
};
