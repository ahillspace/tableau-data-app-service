import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const linkedinMarketingHost = "https://api.linkedin.com/rest";
export const linkedinMarketingVersion = "202611";
const account = z.string().regex(/^urn:li:sponsoredAccount:\d+$/);
const options = z.strictObject({ accountUrn: account });
const input = z
  .strictObject({
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    timeGranularity: z.enum(["DAILY", "MONTHLY", "ALL"]).default("DAILY"),
  })
  .refine(
    (v) =>
      v.startDate <= v.endDate && Date.parse(v.endDate) - Date.parse(v.startDate) <= 365 * 86400000,
    "Use at most 366 ordered inclusive days",
  );
const date = z
  .object({
    year: z.number().int().min(1900).max(9999),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
  })
  .refine(
    (v) =>
      z.iso
        .date()
        .safeParse(
          `${v.year}-${String(v.month).padStart(2, "0")}-${String(v.day).padStart(2, "0")}`,
        ).success,
  );
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const element = z.object({
  pivotValues: z
    .array(z.string().regex(/^urn:li:sponsored(?:Account|Campaign|Creative):\d+$/))
    .length(1),
  dateRange: z.object({ start: date, end: date }),
  impressions: count.optional(),
  clicks: count.optional(),
  landingPageClicks: count.optional(),
  externalWebsiteConversions: count.optional(),
  costInLocalCurrency: z
    .string()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .optional(),
});
const result = z.object({ elements: z.array(element).max(15000) });
const fields =
  "pivotValues,dateRange,impressions,clicks,landingPageClicks,externalWebsiteConversions,costInLocalCurrency";
function encodedDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return `(year:${year},month:${month},day:${day})`;
}
function report(name: string, pivot: "ACCOUNT" | "CAMPAIGN" | "CREATIVE") {
  return defineOperation({
    name: `linkedin-marketing.${name}`,
    contractMajor: 1,
    description:
      "Read one fixed-account advertising performance report using LinkedIn Marketing 202611; no member demographics or writes.",
    requirements: {
      apiHosts: [linkedinMarketingHost],
      authentication: ["authorization_code"],
      connection: true,
    },
    input,
    options,
    output: z.object({
      httpStatus: z.number().int(),
      accountUrn: account,
      version: z.literal(linkedinMarketingVersion),
      result,
      outcome: z.enum(["bounded", "possibly-truncated"]),
      warnings: z.array(z.enum(["empty-no-activity-or-no-access", "provider-element-cap-reached"])),
    }),
    example: { startDate: "2026-10-01", endDate: "2026-10-31" },
    async run({ input, options, upstream }) {
      // Rest.li 2.0 leaves structural punctuation literal and encodes URN resource keys.
      const path = `/adAnalytics?q=analytics&pivot=${pivot}&timeGranularity=${input.timeGranularity}&dateRange=(start:${encodedDate(input.startDate)},end:${encodedDate(input.endDate)})&accounts=List(${encodeURIComponent(options.accountUrn)})&fields=${fields}`;
      const response = await upstream.request({
        host: linkedinMarketingHost,
        path,
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ["Linkedin-Version", linkedinMarketingVersion],
          ["X-Restli-Protocol-Version", "2.0.0"],
        ],
      });
      const raw = await readProviderJson(response, "LinkedInMarketing");
      const parsed = result.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "linkedin-marketing-invalid-response",
          "LinkedIn returned an unexpected advertising report",
          { upstream: "may-have-been-sent" },
        );
      const prefix = `urn:li:sponsored${pivot === "ACCOUNT" ? "Account" : pivot === "CAMPAIGN" ? "Campaign" : "Creative"}:`;
      if (
        parsed.data.elements.some(
          (v) =>
            !v.pivotValues[0]?.startsWith(prefix) ||
            (pivot === "ACCOUNT" && v.pivotValues[0] !== options.accountUrn),
        )
      )
        throw new ServiceError(
          502,
          "linkedin-marketing-invalid-response",
          "LinkedIn report pivot differs from the bound report",
          { upstream: "may-have-been-sent" },
        );
      const capped = parsed.data.elements.length === 15000;
      return {
        httpStatus: response.status,
        accountUrn: options.accountUrn,
        version: "202611" as const,
        result: parsed.data,
        outcome: capped ? ("possibly-truncated" as const) : ("bounded" as const),
        warnings: capped
          ? ["provider-element-cap-reached" as const]
          : parsed.data.elements.length === 0
            ? ["empty-no-activity-or-no-access" as const]
            : [],
      };
    },
  });
}
export const linkedinMarketingProvider: ProviderPackage = {
  id: "linkedin-marketing",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    report("accounts.report", "ACCOUNT"),
    report("campaigns.report", "CAMPAIGN"),
    report("creatives.report", "CREATIVE"),
  ],
};
