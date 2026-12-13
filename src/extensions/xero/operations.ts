import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.xero.com";
const uuid = z.uuid();
const date = z.iso.date();
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const row = z
  .object({
    RowType: z.string(),
    Title: z.string().optional(),
    Cells: z
      .array(
        z
          .object({
            Value: z.string().optional(),
            Attributes: z
              .array(z.object({ Id: z.string().optional(), Value: z.string().optional() }))
              .optional(),
          })
          .catchall(z.json()),
      )
      .optional(),
    Rows: z.array(z.json()).optional(),
  })
  .catchall(z.json());
const accountingStatus = z.object({ Status: z.literal("OK").optional() });
const reports = accountingStatus.extend({
  Reports: z.array(
    z.object({
      ReportID: z.string(),
      ReportName: z.string().optional(),
      ReportType: z.string().optional(),
      ReportTitle: z.string().optional(),
      ReportTitles: z.array(z.string()).optional(),
      ReportDate: z.string().optional(),
      UpdatedDateUTC: z.string().optional(),
      Rows: z.array(row),
      Fields: z.array(z.json()).optional(),
    }),
  ),
});
const account = z.object({
  AccountID: uuid,
  Code: z.string().optional(),
  Name: z.string().optional(),
  Type: z.string().optional(),
  Class: z.string().optional(),
  Status: z.string().optional(),
  CurrencyCode: z.string().optional(),
  TaxType: z.string().optional(),
  ReportingCode: z.string().optional(),
  ReportingCodeName: z.string().optional(),
  UpdatedDateUTC: z.string().optional(),
});
const invoice = z.object({
  InvoiceID: uuid,
  InvoiceNumber: z.string().optional(),
  Type: z.string().optional(),
  Status: z.string().optional(),
  Contact: z.object({ ContactID: uuid.optional(), Name: z.string().optional() }).optional(),
  Date: z.string().optional(),
  DueDate: z.string().optional(),
  DateString: z.string().optional(),
  DueDateString: z.string().optional(),
  CurrencyCode: z.string().optional(),
  CurrencyRate: z.number().optional(),
  SubTotal: z.number().optional(),
  TotalTax: z.number().optional(),
  Total: z.number().optional(),
  AmountDue: z.number().optional(),
  AmountPaid: z.number().optional(),
  AmountCredited: z.number().optional(),
  FullyPaidOnDate: z.string().optional(),
  UpdatedDateUTC: z.string().optional(),
  HasErrors: z.boolean().optional(),
});
const invoiceData = accountingStatus.extend({
  Invoices: z.array(invoice),
  pagination: z
    .object({
      page: integer.optional(),
      pageSize: integer.optional(),
      pageCount: integer.optional(),
      itemCount: integer.optional(),
    })
    .optional(),
});
const range = { fromDate: date, toDate: date };
const compare = {
  periods: z.number().int().min(1).max(11).optional(),
  timeframe: z.enum(["MONTH", "QUARTER", "YEAR"]).optional(),
  standardLayout: z.boolean().optional(),
  paymentsOnly: z.boolean().optional(),
};
const ordered = (v: { fromDate: string; toDate: string }) => v.fromDate <= v.toDate;
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  scope: string;
  tenant?: boolean;
  fixed?: Record<string, string>;
};
const descriptors: Descriptor[] = [
  {
    name: "connections.list",
    path: "/connections",
    input: z.strictObject({ authEventId: uuid.optional() }),
    output: z.array(
      z.object({
        id: uuid,
        tenantId: uuid,
        tenantName: z.string(),
        tenantType: z.string(),
        createdDateUtc: z.string().optional(),
        updatedDateUtc: z.string().optional(),
      }),
    ),
    example: {},
    scope: "existing consent",
  },
  {
    name: "organisation.get",
    path: "/api.xro/2.0/Organisation",
    input: z.strictObject({}),
    output: z.object({
      Organisations: z.array(
        z.object({
          OrganisationID: uuid,
          Name: z.string().optional(),
          LegalName: z.string().optional(),
          BaseCurrency: z.string().optional(),
          CountryCode: z.string().optional(),
          Timezone: z.string().optional(),
          FinancialYearEndDay: integer.optional(),
          FinancialYearEndMonth: integer.optional(),
          OrganisationStatus: z.string().optional(),
          OrganisationType: z.string().optional(),
          IsDemoCompany: z.boolean().optional(),
        }),
      ),
    }),
    example: {},
    scope: "accounting.settings.read",
    tenant: true,
  },
  {
    name: "accounts.list",
    path: "/api.xro/2.0/Accounts",
    input: z.strictObject({ modifiedSince: z.iso.datetime({ offset: true }).optional() }),
    output: z.object({ Accounts: z.array(account) }),
    example: {},
    scope: "accounting.settings.read",
    tenant: true,
  },
  {
    name: "tracking-categories.list",
    path: "/api.xro/2.0/TrackingCategories",
    input: z.strictObject({ includeArchived: z.boolean().optional() }),
    output: z.object({
      TrackingCategories: z.array(
        z.object({
          TrackingCategoryID: uuid,
          Name: z.string().optional(),
          Status: z.string().optional(),
          Options: z
            .array(
              z.object({
                TrackingOptionID: uuid,
                Name: z.string().optional(),
                Status: z.string().optional(),
              }),
            )
            .optional(),
        }),
      ),
    }),
    example: {},
    scope: "accounting.settings.read",
    tenant: true,
  },
  {
    name: "invoices.list",
    path: "/api.xro/2.0/Invoices",
    input: z.strictObject({
      page: z.number().int().min(1).max(100000).default(1),
      pageSize: z.number().int().min(1).max(1000).default(100),
      IDs: z.array(uuid).min(1).max(100).optional(),
      ContactIDs: z.array(uuid).min(1).max(100).optional(),
      Statuses: z
        .array(z.enum(["DRAFT", "SUBMITTED", "DELETED", "AUTHORISED", "PAID", "VOIDED"]))
        .min(1)
        .max(6)
        .optional(),
      modifiedSince: z.iso.datetime({ offset: true }).optional(),
      includeArchived: z.boolean().optional(),
    }),
    output: invoiceData,
    example: {},
    scope: "accounting.invoices.read",
    tenant: true,
    fixed: { summaryOnly: "true", order: "UpdatedDateUTC ASC" },
  },
  {
    name: "invoices.get",
    path: "/api.xro/2.0/Invoices/{InvoiceID}",
    input: z.strictObject({ InvoiceID: uuid }),
    output: invoiceData,
    example: { InvoiceID: "11111111-1111-4111-8111-111111111111" },
    scope: "accounting.invoices.read",
    tenant: true,
  },
  {
    name: "reports.balance-sheet",
    path: "/api.xro/2.0/Reports/BalanceSheet",
    input: z.strictObject({
      date,
      ...compare,
      trackingOptionID1: uuid.optional(),
      trackingOptionID2: uuid.optional(),
    }),
    output: reports,
    example: { date: "2026-10-31" },
    scope: "accounting.reports.balancesheet.read",
    tenant: true,
  },
  {
    name: "reports.profit-and-loss",
    path: "/api.xro/2.0/Reports/ProfitAndLoss",
    input: z
      .strictObject({
        ...range,
        ...compare,
        trackingCategoryID: uuid.optional(),
        trackingCategoryID2: uuid.optional(),
        trackingOptionID: uuid.optional(),
        trackingOptionID2: uuid.optional(),
      })
      .refine(ordered, "Report dates must be ordered"),
    output: reports,
    example: { fromDate: "2026-10-01", toDate: "2026-10-31" },
    scope: "accounting.reports.profitandloss.read",
    tenant: true,
  },
  {
    name: "reports.trial-balance",
    path: "/api.xro/2.0/Reports/TrialBalance",
    input: z.strictObject({ date, paymentsOnly: z.boolean().optional() }),
    output: reports,
    example: { date: "2026-10-31" },
    scope: "accounting.reports.trialbalance.read",
    tenant: true,
  },
  {
    name: "reports.bank-summary",
    path: "/api.xro/2.0/Reports/BankSummary",
    input: z.strictObject(range).refine(ordered, "Report dates must be ordered"),
    output: reports,
    example: { fromDate: "2026-10-01", toDate: "2026-10-31" },
    scope: "accounting.reports.banksummary.read",
    tenant: true,
  },
];
function operation(d: Descriptor) {
  return defineOperation({
    name: `xero.${d.name}`,
    contractMajor: 1,
    description: `Read Xero ${d.name}; requires ${d.scope}. Tenant is fixed by the operator for accounting reads, one bounded JSON response with no replay.`,
    requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
    options: d.tenant ? z.strictObject({ tenantId: uuid }) : z.strictObject({}),
    input: d.input,
    output: z.object({
      tenantId: uuid.optional(),
      outcome: z.enum(["success", "partial"]),
      data: d.output,
      warnings: z.object({ count: integer, detailsOmitted: z.literal(true) }).optional(),
    }),
    example: d.example,
    errors: [
      "xero-http-error",
      "xero-rate-limited",
      "xero-invalid-response",
      "xero-response-too-large",
    ],
    async run({ input: supplied, options, upstream }) {
      const input = supplied as Record<string, unknown>;
      const tenantId = "tenantId" in options ? options.tenantId : undefined;
      const path = d.path.replace(/\{([^}]+)\}/g, (_, k: string) =>
        encodeURIComponent(String(input[k])),
      );
      const query = new URLSearchParams(d.fixed);
      for (const [k, v] of Object.entries(input))
        if (v !== undefined && k !== "modifiedSince" && !d.path.includes(`{${k}}`))
          query.set(k, Array.isArray(v) ? v.join(",") : String(v));
      const response = await upstream.request({
        host,
        method: "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [
          ["accept", "application/json"],
          ...(tenantId ? [["Xero-Tenant-Id", tenantId] as [string, string]] : []),
          ...(typeof input.modifiedSince === "string"
            ? [
                ["If-Modified-Since", new Date(input.modifiedSince).toISOString()] as [
                  string,
                  string,
                ],
              ]
            : []),
        ],
      });
      const raw = await readProviderJson(response, "Xero");
      const parsed = d.output.safeParse(raw);
      if (!parsed.success || (d.tenant && !accountingStatus.safeParse(raw).success))
        throw new ServiceError(
          502,
          "xero-invalid-response",
          "Xero returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      const warningCount =
        raw && typeof raw === "object" && "Warnings" in raw && Array.isArray(raw.Warnings)
          ? raw.Warnings.length
          : 0;
      const failed =
        raw &&
        typeof raw === "object" &&
        "Invoices" in raw &&
        Array.isArray(raw.Invoices) &&
        raw.Invoices.some((v) => v && typeof v === "object" && v.HasErrors === true);
      return {
        ...(tenantId ? { tenantId } : {}),
        outcome: warningCount || failed ? ("partial" as const) : ("success" as const),
        data: parsed.data,
        ...(warningCount
          ? { warnings: { count: warningCount, detailsOmitted: true as const } }
          : {}),
      };
    },
  });
}
export const xeroProvider: ProviderPackage = {
  id: "xero",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
