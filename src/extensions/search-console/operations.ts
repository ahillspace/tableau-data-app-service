import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const searchConsoleHost = "https://searchconsole.googleapis.com";
const url = z
  .string()
  .max(4096)
  .refine((v) => {
    try {
      const u = new URL(v);
      return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash;
    } catch {
      return false;
    }
  }, "Use a fully qualified HTTP(S) URL without user information or fragment");
const site = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => {
    if (v.startsWith("sc-domain:"))
      return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(v.slice(10)) && !v.includes("..");
    return url.safeParse(v).success && v.endsWith("/") && !new URL(v).search;
  }, "Use an exact Search Console sc-domain property or URL-prefix property ending in slash");
const options = z.strictObject({ sites: z.array(site).max(100).default([]) });
const dimension = z.enum([
  "DATE",
  "QUERY",
  "PAGE",
  "COUNTRY",
  "DEVICE",
  "SEARCH_APPEARANCE",
  "HOUR",
  "BRANDED_CLASSIFICATION",
]);
const filter = z.strictObject({
  dimension: z.enum([
    "QUERY",
    "PAGE",
    "COUNTRY",
    "DEVICE",
    "SEARCH_APPEARANCE",
    "BRANDED_CLASSIFICATION",
  ]),
  operator: z.enum([
    "EQUALS",
    "NOT_EQUALS",
    "CONTAINS",
    "NOT_CONTAINS",
    "INCLUDING_REGEX",
    "EXCLUDING_REGEX",
  ]),
  expression: z.string().max(4096),
});
const startRowRange = z.number().int().min(0).max(1000000);
const analytics = z
  .strictObject({
    siteUrl: site,
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    dimensions: z.array(dimension).max(8).default([]),
    type: z
      .enum(["WEB", "IMAGE", "VIDEO", "NEWS", "DISCOVER", "GOOGLE_NEWS", "WEB_MULTIMODAL"])
      .default("WEB"),
    dataState: z.enum(["FINAL", "ALL", "HOURLY_ALL"]).default("FINAL"),
    aggregationType: z.enum(["AUTO", "BY_PROPERTY", "BY_PAGE"]).default("AUTO"),
    filters: z.array(filter).max(20).default([]),
    rowLimit: z.number().int().min(1).max(25000).default(1000),
    startRow: startRowRange.default(0),
  })
  .refine(
    (v) =>
      v.startDate <= v.endDate && Date.parse(v.endDate) - Date.parse(v.startDate) <= 365 * 86400000,
    "Use an ordered date range of at most 366 inclusive days",
  )
  .refine((v) => new Set(v.dimensions).size === v.dimensions.length, "Dimensions cannot repeat")
  .refine(
    (v) =>
      !v.dimensions.includes("HOUR") ||
      (v.dataState === "HOURLY_ALL" &&
        Date.parse(v.endDate) - Date.parse(v.startDate) < 10 * 86400000),
    "Hourly grouping needs HOURLY_ALL and at most ten inclusive days",
  )
  .refine(
    (v) =>
      v.aggregationType !== "BY_PROPERTY" ||
      (!v.dimensions.includes("PAGE") && !v.filters.some((f) => f.dimension === "PAGE")),
    "Property aggregation cannot group/filter by page",
  );
const row = z.object({
  keys: z.array(z.string()).optional(),
  clicks: z.number().finite().nonnegative(),
  impressions: z.number().finite().nonnegative(),
  ctr: z.number().finite().nonnegative(),
  position: z.number().finite().nonnegative(),
});
const sitemap = z.object({
  path: z.string(),
  lastSubmitted: z.string().optional(),
  lastDownloaded: z.string().optional(),
  isPending: z.boolean().optional(),
  isSitemapsIndex: z.boolean().optional(),
  type: z.string().optional(),
  warnings: z.string().optional(),
  errors: z.string().optional(),
  contents: z
    .array(
      z.object({
        type: z.string().optional(),
        submitted: z.string().optional(),
        indexed: z.string().optional(),
      }),
    )
    .optional(),
});
function read<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  result: O,
  build: (v: z.output<I>) => { path: string; body?: unknown },
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `search-console.${name}`,
    contractMajor: 1,
    description,
    requirements: {
      apiHosts: [searchConsoleHost],
      authentication: ["authorization_code"],
      connection: true,
    },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextStartRow: z.number().int().nullable(),
      limitReached: z.boolean(),
    }),
    example,
    async run({ upstream, input, options }) {
      const siteUrl = (input as { siteUrl?: string }).siteUrl;
      if (siteUrl && !options.sites.includes(siteUrl))
        throw new ServiceError(
          400,
          "search-console-site-not-allowed",
          "Property is outside this operation allowlist",
        );
      const req = build(input);
      const response = await upstream.request({
        method: req.body === undefined ? "GET" : "POST",
        host: searchConsoleHost,
        path: req.path,
        headers: [
          ["accept", "application/json"],
          ...(req.body === undefined
            ? []
            : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      });
      const raw = await readProviderJson(response, "SearchConsole");
      const parsed = result.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "searchconsole-invalid-response",
          "Search Console returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      const rows = (parsed.data as { rows?: unknown[] }).rows;
      const paging = input as { rowLimit?: number; startRow?: number };
      if (rows && paging.rowLimit !== undefined && rows.length > paging.rowLimit)
        throw new ServiceError(
          502,
          "searchconsole-invalid-response",
          "Search Console exceeded its requested page bound",
          { upstream: "may-have-been-sent" },
        );
      const continuation = numericContinuation(
        rows &&
          paging.rowLimit !== undefined &&
          paging.startRow !== undefined &&
          rows.length === paging.rowLimit
          ? paging.startRow + rows.length
          : null,
        startRowRange,
      );
      return {
        httpStatus: response.status,
        result: parsed.data as z.input<O>,
        nextStartRow: continuation.cursor,
        limitReached: continuation.limitReached,
      };
    },
  });
}
export const searchConsoleProvider: ProviderPackage = {
  id: "search-console",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    read(
      "sites.list",
      z.strictObject({}),
      z.object({
        siteEntry: z
          .array(z.object({ siteUrl: z.string(), permissionLevel: z.string().optional() }))
          .optional(),
      }),
      () => ({ path: "/webmasters/v3/sites" }),
      {},
      "List properties accessible to the OAuth user; this does not automatically permit them in named per-property operations.",
    ),
    read(
      "sites.get",
      z.strictObject({ siteUrl: site }),
      z.object({ siteUrl: z.string(), permissionLevel: z.string().optional() }),
      (v) => ({ path: `/webmasters/v3/sites/${encodeURIComponent(v.siteUrl)}` }),
      { siteUrl: "sc-domain:example.com" },
      "Read one allowlisted Search Console property permission record without adding/deleting a property.",
    ),
    read(
      "sitemaps.list",
      z.strictObject({ siteUrl: site, sitemapIndex: url.optional() }),
      z.object({ sitemap: z.array(sitemap).optional() }),
      (v) => ({
        path: `/webmasters/v3/sites/${encodeURIComponent(v.siteUrl)}/sitemaps${v.sitemapIndex ? `?${new URLSearchParams({ sitemapIndex: v.sitemapIndex })}` : ""}`,
      }),
      { siteUrl: "sc-domain:example.com" },
      "Read submitted sitemap metadata for a property, optionally beneath a sitemap index; no sitemap URL is fetched.",
    ),
    read(
      "sitemaps.get",
      z.strictObject({ siteUrl: site, feedpath: url }),
      sitemap,
      (v) => ({
        path: `/webmasters/v3/sites/${encodeURIComponent(v.siteUrl)}/sitemaps/${encodeURIComponent(v.feedpath)}`,
      }),
      { siteUrl: "sc-domain:example.com", feedpath: "https://example.com/sitemap.xml" },
      "Read one submitted sitemap metadata record, preserving int64 count strings and pending/error evidence.",
    ),
    read(
      "analytics.query",
      analytics,
      z.object({
        rows: z.array(row).optional(),
        responseAggregationType: z.string().optional(),
        metadata: z
          .object({
            firstIncompleteDate: z.string().optional(),
            firstIncompleteHour: z.string().optional(),
          })
          .optional(),
      }),
      ({ siteUrl, filters, ...body }) => ({
        path: `/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
        body: {
          ...body,
          ...(filters.length ? { dimensionFilterGroups: [{ groupType: "AND", filters }] } : {}),
        },
      }),
      {
        siteUrl: "sc-domain:example.com",
        startDate: "2026-01-01",
        endDate: "2026-01-07",
        dimensions: ["DATE"],
      },
      "Read one top-row Search Analytics page with PT date semantics, typed AND filters, explicit data state and row continuation; completeness is never guaranteed.",
    ),
    read(
      "urls.inspect",
      z
        .strictObject({
          siteUrl: site,
          inspectionUrl: url,
          languageCode: z
            .string()
            .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/)
            .default("en-US"),
        })
        .refine((v) => {
          const inspected = new URL(v.inspectionUrl);
          if (v.siteUrl.startsWith("sc-domain:")) {
            const domain = v.siteUrl.slice(10).toLowerCase();
            return inspected.hostname === domain || inspected.hostname.endsWith(`.${domain}`);
          }
          return inspected.href.startsWith(new URL(v.siteUrl).href);
        }, "Inspection URL must lie within the selected property"),
      z.object({
        inspectionResult: z.object({
          inspectionResultLink: z.string().optional(),
          indexStatusResult: z
            .object({
              verdict: z.string().optional(),
              coverageState: z.string().optional(),
              robotsTxtState: z.string().optional(),
              indexingState: z.string().optional(),
              lastCrawlTime: z.string().optional(),
              pageFetchState: z.string().optional(),
              googleCanonical: z.string().optional(),
              userCanonical: z.string().optional(),
              crawledAs: z.string().optional(),
              sitemap: z.array(z.string()).optional(),
              referringUrls: z.array(z.string()).optional(),
            })
            .optional(),
          richResultsResult: z.object({ verdict: z.string().optional() }).optional(),
        }),
      }),
      (v) => ({ path: "/v1/urlInspection/index:inspect", body: v }),
      { siteUrl: "sc-domain:example.com", inspectionUrl: "https://example.com/" },
      "Inspect one allowlisted property URL as represented in Google index; not a live fetch, indexing request or credential-forwarding operation.",
    ),
  ],
};
