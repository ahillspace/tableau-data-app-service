import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://data.sec.gov";
const options = z.strictObject({
  applicationName: z.string().regex(/^[A-Za-z0-9 ._-]{1,100}$/),
  contactEmail: z
    .email()
    .max(254)
    .refine((s) => !/[\r\n]/.test(s)),
});
const cik = z.string().regex(/^\d{1,10}$/);
const taxonomy = z.enum(["us-gaap", "ifrs-full", "dei", "srt"]);
const tag = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,199}$/);
const paging = {
  offset: z.int().min(0).max(100000).default(0),
  limit: z.int().min(1).max(100).default(50),
};
const fact = z.object({
  start: z.string().optional(),
  end: z.string(),
  val: z.number(),
  accn: z.string(),
  fy: z.number().nullable().optional(),
  fp: z.string().nullable().optional(),
  form: z.string().optional(),
  filed: z.string().optional(),
  frame: z.string().optional(),
});
const row = z.object({
  accessionNumber: z.string(),
  filingDate: z.string(),
  reportDate: z.string(),
  form: z.string(),
  primaryDocument: z.string(),
});
const columns = z.object({
  accessionNumber: z.array(z.string()),
  filingDate: z.array(z.string()),
  reportDate: z.array(z.string()),
  form: z.array(z.string()),
  primaryDocument: z.array(z.string()),
});
const file = z.object({
  name: z.string(),
  filingCount: z.int().nonnegative(),
  filingFrom: z.string(),
  filingTo: z.string(),
});
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "SEC returned an unexpected filing or XBRL response",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const p = schema.safeParse(raw);
  if (!p.success) invalid();
  return p.data;
}
function filings(raw: unknown) {
  const c = parse(columns, raw);
  const n = c.accessionNumber.length;
  if (Object.values(c).some((a) => a.length !== n)) invalid();
  return c.accessionNumber.map((accessionNumber, i) => ({
    accessionNumber,
    filingDate: c.filingDate[i]!,
    reportDate: c.reportDate[i]!,
    form: c.form[i]!,
    primaryDocument: c.primaryDocument[i]!,
  }));
}
function page<T>(rows: T[], offset: number, limit: number) {
  return {
    results: rows.slice(offset, offset + limit),
    total: rows.length,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
  };
}
const requirements = { authentication: ["none"] as const, connection: false, apiHosts: [host] };
export const secedgarProvider: ProviderPackage = {
  id: "sec-edgar",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "sec-edgar.submissions.get",
      contractMajor: 1,
      description:
        "Company filing metadata with a local recent-filings page and supplemental history filenames.",
      requirements,
      options,
      input: z.strictObject({ cik, ...paging }),
      output: z.object({
        cik: z.string(),
        name: z.string(),
        tickers: z.array(z.string()),
        exchanges: z.array(z.string()),
        files: z.array(file),
        results: z.array(row),
        total: z.int(),
        nextOffset: z.int().nullable(),
      }),
      example: { cik: "320193", offset: 0, limit: 25 },
      errors,
      async run(ctx) {
        const i = ctx.input;
        const key = i.cik.padStart(10, "0");
        const p = parse(
          z.object({
            cik: z.union([z.string(), z.number()]),
            name: z.string(),
            tickers: z.array(z.string()),
            exchanges: z.array(z.string()),
            filings: z.object({ recent: z.unknown(), files: z.array(file) }),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: `/submissions/CIK${key}.json`,
              method: "GET",
              headers: [
                ["user-agent", `${ctx.options.applicationName} ${ctx.options.contactEmail}`],
                ["accept", "application/json"],
              ],
            }),
          ),
        );
        if (
          String(p.cik).padStart(10, "0") !== key ||
          p.filings.files.some(
            (f) => !new RegExp(`^CIK${key}-submissions-\\d{3}\\.json$`).test(f.name),
          )
        )
          invalid();
        return {
          cik: key,
          name: p.name,
          tickers: p.tickers,
          exchanges: p.exchanges,
          files: p.filings.files,
          ...page(filings(p.filings.recent), i.offset, i.limit),
        };
      },
    }),
    defineOperation({
      name: "sec-edgar.submissions.file",
      contractMajor: 1,
      description:
        "One operator-selected supplemental submission file; bounded local page, no followed URLs.",
      requirements,
      options,
      input: z
        .strictObject({
          cik,
          fileName: z.string().regex(/^CIK\d{10}-submissions-\d{3}\.json$/),
          ...paging,
        })
        .refine((i) => i.fileName.startsWith(`CIK${i.cik.padStart(10, "0")}-`)),
      output: z.object({ results: z.array(row), total: z.int(), nextOffset: z.int().nullable() }),
      example: {
        cik: "320193",
        fileName: "CIK0000320193-submissions-001.json",
        offset: 0,
        limit: 25,
      },
      errors,
      async run(ctx) {
        const i = ctx.input;
        return page(
          filings(
            await readProviderJson(
              await ctx.upstream.request({
                host,
                path: `/submissions/${i.fileName}`,
                method: "GET",
                headers: [
                  ["user-agent", `${ctx.options.applicationName} ${ctx.options.contactEmail}`],
                  ["accept", "application/json"],
                ],
              }),
            ),
          ),
          i.offset,
          i.limit,
        );
      },
    }),
    defineOperation({
      name: "sec-edgar.xbrl.concept",
      contractMajor: 1,
      description:
        "One company concept and exact reported unit; retain every selected fact's filing and period context.",
      requirements,
      options,
      input: z.strictObject({ cik, taxonomy, tag, unit: z.string().min(1).max(100), ...paging }),
      output: z.object({
        cik: z.string(),
        taxonomy,
        tag,
        label: z.string(),
        unit: z.string(),
        availableUnits: z.array(z.string()),
        unitNotFound: z.boolean(),
        results: z.array(fact),
        total: z.int(),
        nextOffset: z.int().nullable(),
      }),
      example: {
        cik: "320193",
        taxonomy: "us-gaap",
        tag: "EarningsPerShareBasic",
        unit: "USD/shares",
        offset: 0,
        limit: 25,
      },
      errors,
      async run(ctx) {
        const i = ctx.input,
          key = i.cik.padStart(10, "0");
        const p = parse(
          z.object({
            cik: z.number(),
            taxonomy: z.string(),
            tag: z.string(),
            label: z.string(),
            units: z.record(z.string(), z.array(fact)),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: `/api/xbrl/companyconcept/CIK${key}/${i.taxonomy}/${i.tag}.json`,
              method: "GET",
              headers: [
                ["user-agent", `${ctx.options.applicationName} ${ctx.options.contactEmail}`],
                ["accept", "application/json"],
              ],
            }),
          ),
        );
        if (String(p.cik).padStart(10, "0") !== key || p.taxonomy !== i.taxonomy || p.tag !== i.tag)
          invalid();
        return {
          cik: key,
          taxonomy: i.taxonomy,
          tag: i.tag,
          label: p.label,
          unit: i.unit,
          availableUnits: Object.keys(p.units).sort(),
          unitNotFound: !Object.hasOwn(p.units, i.unit),
          ...page(p.units[i.unit] ?? [], i.offset, i.limit),
        };
      },
    }),
    defineOperation({
      name: "sec-edgar.xbrl.frame",
      contractMajor: 1,
      description:
        "Calendar-aligned cross-company frame; preserves accession, entity, dates and unit instead of treating facts as uniform fiscal periods.",
      requirements,
      options,
      input: z.strictObject({
        taxonomy,
        tag,
        unit: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,99}$/),
        period: z.string().regex(/^CY\d{4}(?:Q[1-4]I?)?$/),
        ...paging,
      }),
      output: z.object({
        taxonomy: z.string(),
        tag: z.string(),
        ccp: z.string(),
        uom: z.string(),
        pts: z.int(),
        results: z.array(
          z.object({
            accn: z.string(),
            cik: z.int(),
            entityName: z.string(),
            loc: z.string(),
            start: z.string().optional(),
            end: z.string(),
            val: z.number(),
          }),
        ),
        total: z.int(),
        nextOffset: z.int().nullable(),
      }),
      example: {
        taxonomy: "us-gaap",
        tag: "Assets",
        unit: "USD",
        period: "CY2025Q1I",
        offset: 0,
        limit: 25,
      },
      errors,
      async run(ctx) {
        const i = ctx.input;
        const p = parse(
          z.object({
            taxonomy: z.string(),
            tag: z.string(),
            ccp: z.string(),
            uom: z.string(),
            pts: z.int(),
            data: z.array(
              z.object({
                accn: z.string(),
                cik: z.int(),
                entityName: z.string(),
                loc: z.string(),
                start: z.string().optional(),
                end: z.string(),
                val: z.number(),
              }),
            ),
          }),
          await readProviderJson(
            await ctx.upstream.request({
              host,
              path: `/api/xbrl/frames/${i.taxonomy}/${i.tag}/${i.unit}/${i.period}.json`,
              method: "GET",
              headers: [
                ["user-agent", `${ctx.options.applicationName} ${ctx.options.contactEmail}`],
                ["accept", "application/json"],
              ],
            }),
          ),
        );
        if (
          p.taxonomy !== i.taxonomy ||
          p.tag !== i.tag ||
          p.ccp !== i.period ||
          p.uom !== i.unit.replaceAll("-per-", "/") ||
          p.pts !== p.data.length
        )
          invalid();
        return {
          taxonomy: p.taxonomy,
          tag: p.tag,
          ccp: p.ccp,
          uom: p.uom,
          pts: p.pts,
          ...page(p.data, i.offset, i.limit),
        };
      },
    }),
  ],
};
