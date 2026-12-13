import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const skipRange = z.int().nonnegative().max(1000000);
const options = z.strictObject({
  tenantOrigin: z.url({ abort: true }).refine((v) => {
    const u = new URL(v);
    return u.protocol === "https:" && u.origin === v;
  }),
});
const input = z.strictObject({
  top: z.int().min(1).max(100).default(20),
  skip: skipRange.default(0),
});
const partner = z.object({
  BusinessPartner: z.string(),
  BusinessPartnerCategory: z.string(),
  BusinessPartnerGrouping: z.string(),
  BusinessPartnerIsBlocked: z.boolean(),
  IsMarkedForArchiving: z.boolean(),
});
const sales = z.object({
  SalesOrder: z.string(),
  SalesOrderType: z.string(),
  SalesOrganization: z.string(),
  DistributionChannel: z.string(),
  OrganizationDivision: z.string(),
  TotalNetAmount: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  TransactionCurrency: z.string(),
  CreationDate: z.string().nullable(),
  LastChangeDateTime: z.string().nullable(),
  OverallSDProcessStatus: z.string(),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected SAP OData entity or continuation boundary",
    { upstream: "may-have-been-sent" },
  );
}
function list<O extends z.ZodObject>(c: {
  name: string;
  service: string;
  entity: string;
  key: string;
  row: O;
}) {
  const output = z.object({
    results: z.array(c.row).max(100),
    count: z.string().regex(/^\d+$/).optional(),
    nextSkip: z.int().nullable(),
    limitReached: z.boolean(),
  });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read a fixed SAP S/4HANA OData V2 entity projection with exact tenant/service boundary and bounded client $top/$skip paging; no partner contact data or writes.",
    requirements: { authentication: ["static"], credentialPlacements: ["basic"], connection: true },
    options,
    input,
    output,
    example: { top: 20 },
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const host = `${ctx.options.tenantOrigin}/sap/opu/odata/sap/${c.service}`;
      const q = new URLSearchParams({
        $format: "json",
        $select: Object.keys(c.row.shape).join(","),
        $orderby: `${c.key} asc`,
        $top: String(ctx.input.top),
        $skip: String(ctx.input.skip),
      });

      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `/${c.entity}?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = z
        .object({
          d: z.object({
            results: z.array(c.row).max(100),
            __count: z.string().regex(/^\d+$/).optional(),
            __next: z.string().optional(),
          }),
        })
        .safeParse(raw);
      if (!p.success || p.data.d.results.length > ctx.input.top) throw invalid();
      const continuation = numericContinuation(
        p.data.d.results.length > 0 ? ctx.input.skip + p.data.d.results.length : null,
        skipRange,
      );
      return {
        results: p.data.d.results,
        ...(p.data.d.__count !== undefined ? { count: p.data.d.__count } : {}),
        nextSkip: continuation.cursor,
        limitReached: continuation.limitReached,
      } as z.input<typeof output>;
    },
  });
}
export const saps4hanaProvider: ProviderPackage = {
  id: "sap-s4hana",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    list({
      name: "sap-s4hana.business-partners.list",
      service: "API_BUSINESS_PARTNER",
      entity: "A_BusinessPartner",
      key: "BusinessPartner",
      row: partner,
    }),
    list({
      name: "sap-s4hana.sales-orders.list",
      service: "API_SALES_ORDER_SRV",
      entity: "A_SalesOrder",
      key: "SalesOrder",
      row: sales,
    }),
  ],
};
