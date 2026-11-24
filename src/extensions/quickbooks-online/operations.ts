import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const quickBooksMinorVersion = "75";
const origins = {
  production: "https://quickbooks.api.intuit.com",
  sandbox: "https://sandbox-quickbooks.api.intuit.com",
} as const;
const id = z.string().regex(/^[1-9]\d{0,29}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const date = z.iso.date();
const options = z.strictObject({
  realmId: id,
  environment: z.enum(["production", "sandbox"]).default("production"),
});
const reference = z.object({ value: z.string(), name: z.string().optional() });
const metadata = z.object({
  CreateTime: z.string().optional(),
  LastUpdatedTime: z.string().optional(),
});
const company = z.object({
  Id: z.string(),
  CompanyName: z.string().optional(),
  LegalName: z.string().optional(),
  Country: z.string().optional(),
  FiscalYearStartMonth: z.string().optional(),
  CompanyStartDate: z.string().optional(),
  DefaultTimeZone: z.string().optional(),
  MetaData: metadata.optional(),
});
const account = z.object({
  Id: z.string(),
  Name: z.string(),
  FullyQualifiedName: z.string().optional(),
  Active: z.boolean().optional(),
  AccountType: z.string().optional(),
  AccountSubType: z.string().optional(),
  Classification: z.string().optional(),
  SubAccount: z.boolean().optional(),
  ParentRef: reference.optional(),
  CurrencyRef: reference.optional(),
  CurrentBalance: z.number().optional(),
  CurrentBalanceWithSubAccounts: z.number().optional(),
  MetaData: metadata.optional(),
});
const party = z.object({
  Id: z.string(),
  DisplayName: z.string(),
  CompanyName: z.string().optional(),
  Active: z.boolean().optional(),
  Balance: z.number().optional(),
  BalanceWithJobs: z.number().optional(),
  CurrencyRef: reference.optional(),
  ParentRef: reference.optional(),
  Job: z.boolean().optional(),
  MetaData: metadata.optional(),
});
const transaction = z.object({
  Id: z.string(),
  DocNumber: z.string().optional(),
  TxnDate: z.string().optional(),
  DueDate: z.string().optional(),
  CurrencyRef: reference.optional(),
  ExchangeRate: z.number().optional(),
  TotalAmt: z.number().optional(),
  Balance: z.number().optional(),
  HomeTotalAmt: z.number().optional(),
  HomeBalance: z.number().optional(),
  CustomerRef: reference.optional(),
  VendorRef: reference.optional(),
  APAccountRef: reference.optional(),
  MetaData: metadata.optional(),
});
const nameValue = z
  .object({ Name: z.string(), Value: z.union([z.string(), z.boolean()]) })
  .catchall(z.json());
const report = z
  .object({
    Header: z
      .object({
        ReportName: z.string(),
        Time: z.string().optional(),
        ReportBasis: z.string().optional(),
        StartPeriod: z.string().optional(),
        EndPeriod: z.string().optional(),
        Currency: z.string().optional(),
        SummarizeColumnsBy: z.string().optional(),
        Option: z.array(nameValue).optional(),
      })
      .catchall(z.json()),
    Columns: z
      .object({
        Column: z
          .array(
            z
              .object({
                ColTitle: z.string().optional(),
                ColType: z.string().optional(),
                MetaData: z.array(nameValue).optional(),
              })
              .catchall(z.json()),
          )
          .optional(),
      })
      .catchall(z.json())
      .optional(),
    Rows: z
      .object({ Row: z.array(z.json()).optional() })
      .catchall(z.json())
      .optional(),
  })
  .refine(
    (v) =>
      v.Rows !== undefined ||
      v.Header.Option?.some(
        (o) => o.Name === "NoReportData" && String(o.Value).toLowerCase() === "true",
      ),
    "Report rows or explicit no-data flag required",
  );
const paging = {
  startPosition: z.number().int().min(1).max(1000000000).default(1),
  maxResults: z.number().int().min(1).max(1000).default(100),
};
const directoryInput = z.strictObject({
  ...paging,
  active: z.enum(["active", "inactive", "all"]).default("active"),
  updatedSince: z.iso.datetime({ offset: true }).optional(),
});
const transactionInput = z
  .strictObject({
    ...paging,
    txnDateFrom: date.optional(),
    txnDateTo: date.optional(),
    updatedSince: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    (v) => !v.txnDateFrom || !v.txnDateTo || v.txnDateFrom <= v.txnDateTo,
    "Transaction dates must be ordered",
  );
const basis = z.enum(["Cash", "Accrual"]);
type Descriptor = {
  name: string;
  entity?: "Account" | "Customer" | "Vendor" | "Invoice" | "Bill";
  path?: string;
  input: z.ZodType;
  data: z.ZodType;
  example: z.JSONType;
  query?: boolean;
  report?: boolean;
};
const descriptors: Descriptor[] = [
  {
    name: "company.get",
    path: "/companyinfo/{realmId}",
    input: z.strictObject({}),
    data: z.object({ CompanyInfo: company, time: z.string().optional() }),
    example: {},
  },
  {
    name: "accounts.list",
    entity: "Account",
    input: directoryInput,
    data: account,
    example: {},
    query: true,
  },
  {
    name: "customers.list",
    entity: "Customer",
    input: directoryInput,
    data: party,
    example: {},
    query: true,
  },
  {
    name: "vendors.list",
    entity: "Vendor",
    input: directoryInput,
    data: party,
    example: {},
    query: true,
  },
  {
    name: "invoices.list",
    entity: "Invoice",
    input: transactionInput,
    data: transaction,
    example: {},
    query: true,
  },
  {
    name: "invoices.get",
    entity: "Invoice",
    path: "/invoice/{id}",
    input: z.strictObject({ id }),
    data: z.object({ Invoice: transaction, time: z.string().optional() }),
    example: { id: "123" },
  },
  {
    name: "bills.list",
    entity: "Bill",
    input: transactionInput,
    data: transaction,
    example: {},
    query: true,
  },
  {
    name: "bills.get",
    entity: "Bill",
    path: "/bill/{id}",
    input: z.strictObject({ id }),
    data: z.object({ Bill: transaction, time: z.string().optional() }),
    example: { id: "123" },
  },
  {
    name: "reports.profit-and-loss",
    path: "/reports/ProfitAndLoss",
    input: z
      .strictObject({
        start_date: date,
        end_date: date,
        accounting_method: basis,
        summarize_column_by: z.enum(["Total", "Month", "Quarter", "Year"]).optional(),
      })
      .refine((v) => v.start_date < v.end_date, "Report start_date must precede end_date"),
    data: report,
    example: { start_date: "2026-10-01", end_date: "2026-10-31", accounting_method: "Accrual" },
    report: true,
  },
  {
    name: "reports.balance-sheet",
    path: "/reports/BalanceSheet",
    input: z.strictObject({ end_date: date, accounting_method: basis }),
    data: report,
    example: { end_date: "2026-10-31", accounting_method: "Accrual" },
    report: true,
  },
];
function invalid(): never {
  throw new ServiceError(
    502,
    "quickbooks-online-invalid-response",
    "QuickBooks Online returned an unexpected reporting envelope",
    { upstream: "may-have-been-sent" },
  );
}
function operation(d: Descriptor) {
  const queryData = z.object({
    records: z.array(d.data),
    time: z.string().optional(),
    pagination: z.object({
      startPosition: integer,
      requestedMaxResults: integer,
      maxResults: integer.optional(),
      returnedCount: integer,
      totalCount: integer.optional(),
    }),
  });
  return defineOperation({
    name: `quickbooks-online.${d.name}`,
    contractMajor: 1,
    description: `Read QuickBooks Online ${d.name}; operator-bound realm and environment, minor version 75, projected metadata or native report hierarchy, no writes or replay.`,
    requirements: { authentication: ["authorization_code"], connection: true },
    options,
    input: d.input,
    output: z.object({
      realmId: id,
      environment: z.enum(["production", "sandbox"]),
      data: d.query ? queryData : d.data,
    }),
    example: d.example,
    errors: [
      "quickbooks-online-http-error",
      "quickbooks-online-rate-limited",
      "quickbooks-online-invalid-response",
      "quickbooks-online-response-too-large",
      "quickbooks-online-fault",
    ],
    async run({ input: supplied, options, upstream }) {
      const input = supplied as Record<string, unknown>;
      const query = new URLSearchParams({ minorversion: quickBooksMinorVersion });
      let path = d.path ?? "/query";
      if (d.query) {
        const predicates: string[] = [];
        if (input.active !== undefined)
          predicates.push(
            input.active === "all"
              ? "Active IN (true, false)"
              : `Active = ${input.active === "active" ? "true" : "false"}`,
          );
        if (typeof input.updatedSince === "string")
          predicates.push(`Metadata.LastUpdatedTime >= '${input.updatedSince}'`);
        if (typeof input.txnDateFrom === "string")
          predicates.push(`TxnDate >= '${input.txnDateFrom}'`);
        if (typeof input.txnDateTo === "string") predicates.push(`TxnDate <= '${input.txnDateTo}'`);
        query.set(
          "query",
          `SELECT * FROM ${d.entity}${predicates.length ? ` WHERE ${predicates.join(" AND ")}` : ""} STARTPOSITION ${input.startPosition} MAXRESULTS ${input.maxResults}`,
        );
      } else {
        path = path
          .replace(/\{realmId\}/g, options.realmId)
          .replace(/\{id\}/g, () => String(input.id));
        for (const [k, v] of Object.entries(input))
          if (k !== "id" && v !== undefined) query.set(k, String(v));
      }
      const response = await upstream.request({
        host: origins[options.environment],
        method: "GET",
        path: `/v3/company/${options.realmId}${path}?${query}`,
        headers: [["accept", "application/json"]],
      });
      if (response.status === 429) {
        response.body.destroy();
        const header = response.headers.find(([k]) => k.toLowerCase() === "retry-after")?.[1];
        const seconds = header && /^\d+$/.test(header) ? Number(header) : undefined;
        throw new ServiceError(
          429,
          "quickbooks-online-rate-limited",
          "QuickBooks Online throttled this request; wait before another request",
          {
            upstream: "may-have-been-sent",
            upstreamStatus: 429,
            retryAfterSeconds:
              seconds !== undefined && Number.isSafeInteger(seconds) ? Math.max(60, seconds) : 60,
          },
        );
      }
      const raw = await readProviderJson(response, "QuickBooks-Online");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
      const root = raw as Record<string, unknown>;
      const qr = root.QueryResponse;
      if (root.Fault || (qr && typeof qr === "object" && "Fault" in qr))
        throw new ServiceError(
          502,
          "quickbooks-online-fault",
          "QuickBooks Online returned a provider fault instead of financial data",
          { upstream: "may-have-been-sent" },
        );
      let data: unknown;
      if (d.query) {
        if (!qr || typeof qr !== "object" || Array.isArray(qr)) return invalid();
        const value = qr as Record<string, unknown>;
        if (
          value[d.entity ?? ""] === undefined &&
          Object.keys(value).some((k) => !["startPosition", "maxResults", "totalCount"].includes(k))
        )
          return invalid();
        const records = z.array(d.data).safeParse(value[d.entity ?? ""] ?? []);
        if (!records.success) return invalid();
        const paging = z
          .object({
            startPosition: integer.optional(),
            maxResults: integer.optional(),
            totalCount: integer.optional(),
          })
          .safeParse(value);
        if (!paging.success) return invalid();
        data = {
          records: records.data,
          ...(typeof root.time === "string" ? { time: root.time } : {}),
          pagination: {
            startPosition: paging.data.startPosition ?? Number(input.startPosition),
            requestedMaxResults: Number(input.maxResults),
            ...(paging.data.maxResults !== undefined ? { maxResults: paging.data.maxResults } : {}),
            returnedCount: records.data.length,
            ...(paging.data.totalCount !== undefined ? { totalCount: paging.data.totalCount } : {}),
          },
        };
      } else {
        const parsed = d.data.safeParse(root);
        if (!parsed.success) return invalid();
        if (
          d.report &&
          root.Header &&
          typeof root.Header === "object" &&
          "ReportName" in root.Header &&
          root.Header.ReportName !== path.split("/").at(-1)
        )
          return invalid();
        data = parsed.data;
      }
      return { realmId: options.realmId, environment: options.environment, data };
    },
  });
}
export const quickBooksOnlineProvider: ProviderPackage = {
  id: "quickbooks-online",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
