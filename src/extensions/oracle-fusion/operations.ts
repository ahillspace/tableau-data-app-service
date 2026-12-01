import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";
export const oracleFusionResourceVersion = "11.13.18.05";
const offsetRange = z.int().nonnegative().max(1000000);
const options = z.strictObject({
  apiBase: z.string().regex(/^https:\/\/[a-z0-9.-]+\/fscmRestApi\/resources\/11\.13\.18\.05$/),
});
const input = z
  .strictObject({
    fromDate: z.iso.date(),
    untilDate: z.iso.date(),
    limit: z.int().min(1).max(100).default(20),
    offset: offsetRange.default(0),
  })
  .refine((i) => {
    const d = Date.parse(i.untilDate) - Date.parse(i.fromDate);
    return d >= 0 && d <= 31 * 86400000;
  });
const payables = z.object({
  InvoiceId: z.int(),
  InvoiceNumber: z.string().nullable(),
  InvoiceDate: z.string().nullable(),
  InvoiceCurrency: z.string().nullable(),
  InvoiceAmount: z.number().finite().nullable(),
  AmountPaid: z.number().finite().nullable(),
  PaidStatus: z.string().nullable(),
  ValidationStatus: z.string().nullable(),
  BusinessUnit: z.string().nullable(),
  LastUpdateDate: z.string().nullable(),
});
const receivables = z.object({
  CustomerTransactionId: z.int(),
  TransactionNumber: z.string().nullable(),
  TransactionDate: z.string().nullable(),
  InvoiceCurrencyCode: z.string().nullable(),
  EnteredAmount: z.number().finite().nullable(),
  InvoiceBalanceAmount: z.number().finite().nullable(),
  InvoiceStatus: z.string().nullable(),
  BusinessUnit: z.string().nullable(),
  LastUpdateDate: z.string().nullable(),
});
function list<O extends z.ZodObject>(c: {
  name: string;
  entity: string;
  id: string;
  date: string;
  row: O;
}) {
  const output = z.object({
    items: z.array(c.row).max(100),
    count: z.int().nonnegative(),
    hasMore: z.boolean(),
    limit: z.int().positive(),
    offset: z.int().nonnegative(),
    nextOffset: z.int().nullable(),
    limitReached: z.boolean(),
  });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one Oracle Fusion Financials ADF invoice page with fixed selected non-contact fields, date filters, numeric paging and source decimal amounts.",
    requirements: { authentication: ["static"], credentialPlacements: ["basic"], connection: true },
    options,
    input,
    output,
    example: { fromDate: "2025-01-01", untilDate: "2025-01-31", limit: 20 },
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const i = ctx.input;
      const q = new URLSearchParams({
        fields: Object.keys(c.row.shape).join(","),
        onlyData: "true",
        orderBy: `${c.id}:asc`,
        q: `${c.date}>='${i.fromDate}';${c.date}<='${i.untilDate}'`,
        limit: String(i.limit),
        offset: String(i.offset),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host: ctx.options.apiBase,
          path: `/${c.entity}?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = z
        .object({
          items: z.array(c.row).max(100),
          count: z.int().nonnegative(),
          hasMore: z.boolean(),
          limit: z.int().positive(),
          offset: z.int().nonnegative(),
        })
        .safeParse(raw);
      if (
        !p.success ||
        p.data.count !== p.data.items.length ||
        p.data.offset !== i.offset ||
        p.data.limit > i.limit ||
        p.data.items.length > p.data.limit ||
        (p.data.hasMore && p.data.count === 0)
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected Oracle invoice paging response",
          { upstream: "may-have-been-sent" },
        );
      const continuation = numericContinuation(
        p.data.hasMore ? i.offset + p.data.count : null,
        offsetRange,
      );
      return {
        ...p.data,
        nextOffset: continuation.cursor,
        limitReached: continuation.limitReached,
      } as z.input<typeof output>;
    },
  });
}
export const oraclefusionProvider: ProviderPackage = {
  id: "oracle-fusion",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    list({
      name: "oracle-fusion.payables-invoices.list",
      entity: "invoices",
      id: "InvoiceId",
      date: "InvoiceDate",
      row: payables,
    }),
    list({
      name: "oracle-fusion.receivables-invoices.list",
      entity: "receivablesInvoices",
      id: "CustomerTransactionId",
      date: "TransactionDate",
      row: receivables,
    }),
  ],
};
