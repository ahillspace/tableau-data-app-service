import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.crossref.org";
const options = z.strictObject({ contactEmail: z.email().max(254).optional() });
const doi = z
  .string()
  .min(7)
  .max(1000)
  .regex(/^10\.\d{4,9}\/[^\s]+$/);
const work = z.object({
  DOI: z.string(),
  title: z.array(z.string()).optional(),
  type: z.string(),
  publisher: z.string().optional(),
  source: z.string().optional(),
  member: z.string().optional(),
  "container-title": z.array(z.string()).optional(),
  "is-referenced-by-count": z.int().nonnegative().optional(),
  "reference-count": z.int().nonnegative().optional(),
  issued: z.object({ "date-parts": z.array(z.array(z.int()).max(3)) }).optional(),
  author: z
    .array(
      z.object({
        given: z.string().optional(),
        family: z.string().optional(),
        name: z.string().optional(),
        ORCID: z.string().optional(),
      }),
    )
    .optional(),
  funder: z
    .array(
      z.object({
        DOI: z.string().optional(),
        name: z.string().optional(),
        award: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});
const input = z
  .strictObject({
    query: z.string().max(500).optional(),
    author: z.string().max(200).optional(),
    funderDoi: z
      .string()
      .regex(/^10\.13039\/\d+$/)
      .optional(),
    fromDate: z.iso.date(),
    untilDate: z.iso.date(),
    rows: z.int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(20000).default("*"),
  })
  .refine((i) => {
    const d = Date.parse(i.untilDate) - Date.parse(i.fromDate);
    return d >= 0 && d <= 366 * 86400000;
  });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Crossref metadata response",
    { upstream: "may-have-been-sent" },
  );
}
const output = z.object({
  totalResults: z.int().nonnegative(),
  items: z.array(work).max(100),
  nextCursor: z.string().nullable(),
});
export const crossrefProvider: ProviderPackage = {
  id: "crossref",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "crossref.works.get",
      contractMajor: 1,
      description:
        "Read Crossref's deposited DOI metadata, citation/reference counts and funding provenance without following publisher/fulltext links.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options,
      input: z.strictObject({ doi }),
      output: work,
      example: { doi: "10.1038/nphys1170" },
      async run(ctx) {
        const q = new URLSearchParams();
        if (ctx.options.contactEmail) q.set("mailto", ctx.options.contactEmail);
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host,
            path: `/works/${encodeURIComponent(ctx.input.doi)}${q.size ? `?${q}` : ""}`,
            method: "GET",
          }),
        );
        const p = z.object({ status: z.literal("ok"), message: work }).safeParse(raw);
        if (!p.success || p.data.message.DOI.toLowerCase() !== ctx.input.doi.toLowerCase())
          throw invalid();
        return p.data.message;
      },
    }),
    defineOperation({
      name: "crossref.works.search",
      contractMajor: 1,
      description:
        "Read one cursor page of date-bounded Crossref works with optional text/author/funder selection; metadata only.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options,
      input,
      output,
      example: { query: "climate", fromDate: "2025-01-01", untilDate: "2025-12-31", rows: 20 },
      async run(ctx) {
        const i = ctx.input;
        const filter = [
          `from-pub-date:${i.fromDate}`,
          `until-pub-date:${i.untilDate}`,
          ...(i.funderDoi ? [`funder:${i.funderDoi}`] : []),
        ];
        const q = new URLSearchParams({
          filter: filter.join(","),
          rows: String(i.rows),
          cursor: i.cursor,
          sort: "indexed",
          order: "desc",
        });
        if (i.query) q.set("query", i.query);
        if (i.author) q.set("query.author", i.author);
        if (ctx.options.contactEmail) q.set("mailto", ctx.options.contactEmail);
        const raw = await readProviderJson(
          await ctx.upstream.request({ host, path: `/works?${q}`, method: "GET" }),
        );
        const p = z
          .object({
            status: z.literal("ok"),
            message: z.object({
              "total-results": z.int().nonnegative(),
              "next-cursor": z.string().min(1).max(20000).optional(),
              items: z.array(work).max(100),
            }),
          })
          .safeParse(raw);
        if (
          !p.success ||
          p.data.message.items.length > i.rows ||
          (p.data.message.items.length === i.rows && !p.data.message["next-cursor"])
        )
          throw invalid();
        const m = p.data.message;
        return {
          totalResults: m["total-results"],
          items: m.items,
          nextCursor: m.items.length === i.rows ? m["next-cursor"]! : null,
        };
      },
    }),
  ],
};
