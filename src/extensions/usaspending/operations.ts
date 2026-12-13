import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.usaspending.gov";
const date = z.iso.date().refine((s) => s >= "2007-10-01");
const code = z.enum([
  "A",
  "B",
  "C",
  "D",
  "02",
  "03",
  "04",
  "05",
  "06",
  "07",
  "08",
  "09",
  "10",
  "11",
  "IDV_A",
  "IDV_B",
  "IDV_B_A",
  "IDV_B_B",
  "IDV_B_C",
  "IDV_C",
  "IDV_D",
  "IDV_E",
]);
const awardGroups: readonly (readonly string[])[] = [
  ["A", "B", "C", "D"],
  ["IDV_A", "IDV_B", "IDV_B_A", "IDV_B_B", "IDV_B_C", "IDV_C", "IDV_D", "IDV_E"],
  ["02", "03", "04", "05"],
  ["06", "10"],
  ["07", "08"],
  ["09", "11"],
];
const bounds = {
  startDate: date,
  endDate: date,
  awardTypeCodes: z
    .array(code)
    .min(1)
    .max(20)
    .refine((a) => new Set(a).size === a.length),
  awardingAgencyName: z.string().min(1).max(200).optional(),
};
const validWindow = (i: { startDate: string; endDate: string }) => {
  const days = (Date.parse(i.endDate) - Date.parse(i.startDate)) / 86400000;
  return days >= 0 && days < 366;
};
function filters(i: z.infer<z.ZodObject<typeof bounds>>) {
  return {
    time_period: [{ start_date: i.startDate, end_date: i.endDate }],
    award_type_codes: i.awardTypeCodes,
    ...(i.awardingAgencyName
      ? { agencies: [{ type: "awarding", tier: "toptier", name: i.awardingAgencyName }] }
      : {}),
  };
}
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
const requirements = { authentication: ["none"] as const, connection: false, apiHosts: [host] };
const options = z.strictObject({});
function awardProjection(codes: z.infer<typeof code>[]) {
  const loans = codes.every((c) => c === "07" || c === "08");
  const procurement = codes.some((c) => ["A", "B", "C", "D"].includes(c) || c.startsWith("IDV_"));
  return {
    fields: [
      "Award ID",
      ...(loans
        ? ["Issued Date", "Loan Value", "Subsidy Cost"]
        : ["Start Date", "End Date", "Award Amount"]),
      "Awarding Agency",
      "Awarding Sub Agency",
      procurement ? "Contract Award Type" : "Award Type",
      "generated_internal_id",
    ],
    sort: loans ? "Loan Value" : "Award Amount",
  };
}
const award = z.object({
  internal_id: z.number(),
  "Award ID": z.string().nullable().optional(),
  "Start Date": z.string().nullable().optional(),
  "End Date": z.string().nullable().optional(),
  "Award Amount": z.number().nullable().optional(),
  "Issued Date": z.string().nullable().optional(),
  "Loan Value": z.number().nullable().optional(),
  "Subsidy Cost": z.number().nullable().optional(),
  "Awarding Agency": z.string().nullable().optional(),
  "Awarding Sub Agency": z.string().nullable().optional(),
  "Award Type": z.string().nullable().optional(),
  "Contract Award Type": z.string().nullable().optional(),
  generated_internal_id: z.string().optional(),
});
const meta = z.object({
  page: z.int(),
  hasNext: z.boolean(),
  hasPrevious: z.boolean().optional(),
  next: z.int().nullable().optional(),
  previous: z.int().nullable().optional(),
});
const time = z.object({
  time_period: z.object({
    calendar_year: z.string().optional(),
    fiscal_year: z.string().optional(),
    quarter: z.string().optional(),
    month: z.string().optional(),
  }),
  aggregated_amount: z.number(),
  total_outlays: z.number().nullable(),
  Contract_Obligations: z.number().optional(),
  Loan_Obligations: z.number().optional(),
  Idv_Obligations: z.number().optional(),
  Grant_Obligations: z.number().optional(),
  Direct_Obligations: z.number().optional(),
  Other_Obligations: z.number().optional(),
});
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const p = schema.safeParse(raw);
  if (!p.success)
    throw new ServiceError(
      502,
      "provider-invalid-response",
      "USAspending returned an unexpected reporting response",
      { upstream: "may-have-been-sent" },
    );
  return p.data;
}
export const usaspendingProvider: ProviderPackage = {
  id: "usaspending",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "usaspending.awards.search",
      contractMajor: 1,
      description:
        "One fixed-projection prime-award page with an explicit <=366-day filter; award totals are not transaction obligations.",
      requirements,
      options,
      input: z
        .strictObject({
          ...bounds,
          page: z.int().min(1).max(1000).default(1),
          limit: z.int().min(1).max(100).default(25),
        })
        .refine(validWindow)
        .refine(
          (i) => awardGroups.some((group) => i.awardTypeCodes.every((c) => group.includes(c))),
          {
            path: ["awardTypeCodes"],
            message:
              "Award types must belong to one group: contracts, IDVs, grants, direct payments, loans or other assistance",
          },
        ),
      output: z.object({
        spending_level: z.literal("awards"),
        limit: z.int(),
        results: z.array(award).max(100),
        page_metadata: meta,
        messages: z.array(z.string()),
        nextPage: z.int().nullable(),
        pageLimitReached: z.boolean(),
      }),
      example: {
        startDate: "2025-01-01",
        endDate: "2025-01-31",
        awardTypeCodes: ["A", "B", "C", "D"],
        page: 1,
        limit: 25,
      },
      errors,
      async run(ctx) {
        const i = ctx.input;
        const projection = awardProjection(i.awardTypeCodes);
        const p = parse(
          z.object({
            spending_level: z.literal("awards"),
            limit: z.int(),
            results: z.array(award).max(100),
            page_metadata: meta,
            messages: z.array(z.string()).default([]),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: "/api/v2/search/spending_by_award/",
              method: "POST",
              headers: [
                ["content-type", "application/json"],
                ["accept", "application/json"],
              ],
              body: JSON.stringify({
                filters: filters(i),
                fields: projection.fields,
                spending_level: "awards",
                page: i.page,
                limit: i.limit,
                sort: projection.sort,
                order: "desc",
              }),
            }),
          ),
        );
        if (p.page_metadata.page !== i.page || p.limit !== i.limit || p.results.length > i.limit)
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "USAspending returned a mismatched page",
            { upstream: "may-have-been-sent" },
          );
        return {
          ...p,
          nextPage: p.page_metadata.hasNext && i.page < 1000 ? i.page + 1 : null,
          pageLimitReached: p.page_metadata.hasNext && i.page === 1000,
        };
      },
    }),
    defineOperation({
      name: "usaspending.spending.over-time",
      contractMajor: 1,
      description:
        "Prime transaction obligations and outlays by explicit month, quarter or year; <=366-day request.",
      requirements,
      options,
      input: z
        .strictObject({
          ...bounds,
          group: z.enum(["calendar_year", "fiscal_year", "quarter", "month"]),
        })
        .refine(validWindow),
      output: z.object({
        group: z.enum(["calendar_year", "fiscal_year", "quarter", "month"]),
        spending_level: z.literal("transactions"),
        results: z.array(time).max(14),
        messages: z.array(z.string()),
      }),
      example: {
        startDate: "2025-01-01",
        endDate: "2025-12-31",
        awardTypeCodes: ["A", "B", "C", "D"],
        group: "month",
      },
      errors,
      async run(ctx) {
        const i = ctx.input;
        const p = parse(
          z.object({
            group: z.enum(["calendar_year", "fiscal_year", "quarter", "month"]),
            spending_level: z.literal("transactions"),
            results: z.array(time).max(14),
            messages: z.array(z.string()).default([]),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: "/api/v2/search/spending_over_time/",
              method: "POST",
              headers: [
                ["content-type", "application/json"],
                ["accept", "application/json"],
              ],
              body: JSON.stringify({
                filters: filters(i),
                group: i.group,
                spending_level: "transactions",
              }),
            }),
          ),
        );
        if (p.group !== i.group)
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "USAspending returned a mismatched aggregation",
            { upstream: "may-have-been-sent" },
          );
        return p;
      },
    }),
    defineOperation({
      name: "usaspending.agency.get",
      contractMajor: 1,
      description:
        "Public agency identity and reporting warnings for one explicit federal fiscal year.",
      requirements,
      options,
      input: z.strictObject({
        toptierCode: z.string().regex(/^\d{3,4}$/),
        fiscalYear: z.int().min(2008).max(9999),
      }),
      output: z.object({
        fiscal_year: z.int(),
        toptier_code: z.string(),
        name: z.string(),
        abbreviation: z.string().nullable(),
        agency_id: z.int(),
        subtier_agency_count: z.int(),
        messages: z.array(z.string()),
      }),
      example: { toptierCode: "020", fiscalYear: 2025 },
      errors,
      async run(ctx) {
        const i = ctx.input;
        const p = parse(
          z.object({
            fiscal_year: z.int(),
            toptier_code: z.string(),
            name: z.string(),
            abbreviation: z.string().nullable(),
            agency_id: z.int(),
            subtier_agency_count: z.int(),
            messages: z.array(z.string()),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: `/api/v2/agency/${i.toptierCode}/?fiscal_year=${i.fiscalYear}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (p.toptier_code !== i.toptierCode || p.fiscal_year !== i.fiscalYear)
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "USAspending returned a different agency or year",
            { upstream: "may-have-been-sent" },
          );
        return p;
      },
    }),
  ],
};
