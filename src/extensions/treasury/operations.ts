import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service";
const common = {
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  pageNumber: z.int().min(1).max(100000).default(1),
  pageSize: z.int().min(1).max(1000).default(100),
};
function window(i: { startDate: string; endDate: string }) {
  const d = Date.parse(i.endDate) - Date.parse(i.startDate);
  return d >= 0 && d <= 366 * 86400000;
}
const meta = z.object({
  count: z.int().nonnegative(),
  labels: z.record(z.string(), z.string()),
  dataTypes: z.record(z.string(), z.string()),
  dataFormats: z.record(z.string(), z.string()),
  "total-count": z.int().nonnegative(),
  "total-pages": z.int().nonnegative(),
});
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  row: O;
  example: z.JSONType;
  path: string;
  fields: string;
  filter(i: z.output<I>): string;
  sort: string;
}) {
  const output = z.object({
    data: z.array(c.row).max(1000),
    meta,
    pageNumber: z.int(),
    nextPage: z.int().nullable(),
  });
  return defineOperation({
    name: c.name,
    description:
      "Read one bounded public Treasury Fiscal Data page, retaining string precision and field metadata without following provider URLs.",
    contractMajor: 1,
    requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
    options: z.strictObject({}),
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
      const i = ctx.input as {
        startDate: string;
        endDate: string;
        pageNumber: number;
        pageSize: number;
      };
      const q = new URLSearchParams({
        format: "json",
        fields: c.fields,
        filter: `record_date:gte:${i.startDate},record_date:lte:${i.endDate}${c.filter(ctx.input)}`,
        sort: c.sort,
        "page[size]": String(i.pageSize),
        "page[number]": String(i.pageNumber),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `${c.path}?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = z.object({ data: z.array(c.row).max(1000), meta }).safeParse(raw);
      if (!p.success || p.data.data.length > i.pageSize || p.data.meta.count !== p.data.data.length)
        throw new ServiceError(502, "provider-invalid-response", "Unexpected Treasury data page", {
          upstream: "may-have-been-sent",
        });
      return {
        ...p.data,
        pageNumber: i.pageNumber,
        nextPage: i.pageNumber < p.data.meta["total-pages"] ? i.pageNumber + 1 : null,
      } as z.input<typeof output>;
    },
  });
}
export const treasuryProvider: ProviderPackage = {
  id: "treasury",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "treasury.debt.query",
      input: z.strictObject(common).refine(window),
      row: z.object({
        record_date: z.string(),
        tot_pub_debt_out_amt: z.string(),
        debt_held_public_amt: z.string(),
        intragov_hold_amt: z.string(),
      }),
      example: { startDate: "2025-01-01", endDate: "2025-01-10", pageSize: 2 },
      path: "/v2/accounting/od/debt_to_penny",
      fields: "record_date,tot_pub_debt_out_amt,debt_held_public_amt,intragov_hold_amt",
      filter: () => "",
      sort: "record_date",
    }),
    operation({
      name: "treasury.exchange-rates.query",
      input: z
        .strictObject({
          ...common,
          countryCurrency: z
            .string()
            .min(3)
            .max(150)
            .regex(/^[A-Za-z0-9 .'-]+$/),
        })
        .refine(window),
      row: z.object({
        record_date: z.string(),
        country_currency_desc: z.string(),
        exchange_rate: z.string(),
        effective_date: z.string(),
      }),
      example: {
        startDate: "2025-01-01",
        endDate: "2025-12-31",
        countryCurrency: "Canada-Dollar",
        pageSize: 10,
      },
      path: "/v1/accounting/od/rates_of_exchange",
      fields: "record_date,country_currency_desc,exchange_rate,effective_date",
      filter: (i) => `,country_currency_desc:eq:${i.countryCurrency}`,
      sort: "record_date,effective_date,country_currency_desc",
    }),
  ],
};
