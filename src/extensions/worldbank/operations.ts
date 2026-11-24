import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.worldbank.org/v2";
const paging = { page: z.int().min(1).default(1), perPage: z.int().min(1).max(1000).default(50) };
const code = z.string().regex(/^[A-Z0-9]{2,3}$/i);
const seriesId = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,250}$/);
const source = z.int().min(1);
const count = z.union([
  z.int().nonnegative(),
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()),
]);
const wirePage = z.object({
  page: count,
  pages: count,
  per_page: count,
  total: count,
  sourceid: z.string().optional(),
  lastupdated: z.string().optional(),
});
const pageInfo = z.object({
  page: z.int(),
  pages: z.int(),
  perPage: z.int(),
  total: z.int(),
  sourceId: z.string().optional(),
  lastUpdated: z.string().optional(),
});
const period = z
  .string()
  .regex(/^\d{4}(?:Q[1-4]|M(?:0[1-9]|1[0-2]))?(?::\d{4}(?:Q[1-4]|M(?:0[1-9]|1[0-2]))?)?$/);
const pair = z.object({ id: z.string(), value: z.string() }).catchall(z.json());
const country = z
  .object({ id: z.string(), iso2Code: z.string(), name: z.string(), region: pair })
  .catchall(z.json());
const indicator = z.object({ id: z.string(), name: z.string(), source: pair }).catchall(z.json());
const point = z
  .object({
    country: pair,
    indicator: pair,
    date: z.string(),
    value: z.union([z.number(), z.string(), z.null()]),
  })
  .catchall(z.json());
type Page = { page: number; perPage: number };
type Inputs = { path: string; query?: Record<string, string | number | undefined> };

function list<I extends z.ZodType<Page>, O extends z.ZodType>(
  name: string,
  description: string,
  input: I,
  item: O,
  example: z.JSONType,
  request: (input: z.output<I>) => Inputs,
) {
  const wire = z.tuple([wirePage, z.array(item).nullable()]);
  return defineOperation({
    name: `worldbank.${name}`,
    description,
    contractMajor: 1,
    example,
    input,
    options: z.strictObject({}),
    requirements: { apiHosts: [host], authentication: ["none"] },
    output: z.object({ pagination: pageInfo, rows: z.array(item) }),
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-response-too-large",
      "provider-invalid-response",
      "worldbank-api-error",
    ],
    async run({ upstream, input }) {
      const { path, query } = request(input);
      const q = new URLSearchParams({
        format: "json",
        page: String(input.page),
        per_page: String(input.perPage),
      });
      for (const [key, value] of Object.entries(query ?? {}))
        if (value !== undefined) q.set(key, String(value));
      const value = await readProviderJson(
        await upstream.request({
          host,
          method: "GET",
          path: `${path}?${q}`,
          headers: [["accept", "application/json"]],
        }),
      );
      // This API can deliver a provider error inside an HTTP 200 response.
      if (Array.isArray(value) && value[0] && Array.isArray(value[0].message))
        throw new ServiceError(
          502,
          "worldbank-api-error",
          "World Bank rejected the requested indicator or parameters",
          { upstream: "may-have-been-sent" },
        );
      const parsed = wire.safeParse(value);
      if (!parsed.success || (parsed.data[1] === null && parsed.data[0].total !== 0))
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "World Bank returned an unexpected page",
          { upstream: "may-have-been-sent" },
        );
      const [meta, rows] = parsed.data;
      return {
        pagination: {
          page: meta.page,
          pages: meta.pages,
          perPage: meta.per_page,
          total: meta.total,
          ...(meta.sourceid ? { sourceId: meta.sourceid } : {}),
          ...(meta.lastupdated ? { lastUpdated: meta.lastupdated } : {}),
        },
        rows: (rows ?? []) as z.input<O>[],
      };
    },
  });
}
const page = z.strictObject(paging);
const data = z
  .strictObject({
    ...paging,
    countries: z.union([z.literal("all"), z.array(code).min(1).max(50)]).default("all"),
    indicators: z.array(seriesId).min(1).max(60),
    source: source.optional(),
    date: period.optional(),
    mostRecent: z.int().min(1).max(1000).optional(),
    mostRecentNonempty: z.int().min(1).max(1000).optional(),
  })
  .refine(
    (i) => i.indicators.length === 1 || i.source !== undefined,
    "Choose a source when requesting multiple indicators.",
  )
  .refine(
    (i) => [i.date, i.mostRecent, i.mostRecentNonempty].filter((x) => x !== undefined).length <= 1,
    "Choose one date or recency filter.",
  )
  .refine((i) => i.indicators.join(";").length <= 1500, "Choose fewer or shorter indicator codes.");
export const worldbankProvider: ProviderPackage = {
  id: "worldbank",
  apiMajor: API_MAJOR,
  version: "1.0.0",
  operations: [
    list(
      "countries.list",
      "List countries and aggregates with World Bank classifications.",
      page,
      country,
      {},
      () => ({ path: "/country" }),
    ),
    list(
      "countries.get",
      "Read metadata for an exact two- or three-letter country or aggregate code.",
      z.strictObject({ ...paging, country: code }),
      country,
      { country: "CAN" },
      ({ country }) => ({ path: "/country/" + country }),
    ),
    list(
      "sources.list",
      "List statistical data sources with their IDs and published metadata.",
      page,
      z.object({ id: z.string(), name: z.string() }).catchall(z.json()),
      {},
      () => ({ path: "/sources" }),
    ),
    list(
      "topics.list",
      "List World Bank indicator topics.",
      page,
      z.object({ id: z.string(), value: z.string() }).catchall(z.json()),
      {},
      () => ({ path: "/topic" }),
    ),
    list(
      "regions.list",
      "List regions and regional aggregates.",
      page,
      z.object({ code: z.string(), name: z.string() }).catchall(z.json()),
      {},
      () => ({ path: "/region" }),
    ),
    list("income-levels.list", "List income group codes and labels.", page, pair, {}, () => ({
      path: "/incomelevel",
    })),
    list(
      "indicators.list",
      "Read an indicator metadata page, optionally restricted to one source or topic.",
      z.strictObject({ ...paging, source: source.optional(), topic: source.optional() }),
      indicator,
      { source: 2 },
      ({ source, topic }) => ({
        path: topic ? `/topic/${topic}/indicator` : "/indicator",
        query: { source },
      }),
    ),
    list(
      "indicators.get",
      "Read a specific indicator's metadata and source notes.",
      z.strictObject({ ...paging, indicator: seriesId, source: source.optional() }),
      indicator,
      { indicator: "SP.POP.TOTL", source: 2 },
      ({ indicator, source }) => ({ path: "/indicator/" + indicator, query: { source } }),
    ),
    list(
      "observations.list",
      "Read dated country-indicator values, retaining null observations and the source update date.",
      data,
      point,
      { countries: ["CAN", "USA"], indicators: ["SP.POP.TOTL"], date: "2020:2021", source: 2 },
      ({ countries, indicators, source, date, mostRecent, mostRecentNonempty }) => ({
        path: `/country/${countries === "all" ? "all" : countries.join(";")}/indicator/${indicators.join(";")}`,
        query: { source, date, mrv: mostRecent, mrnev: mostRecentNonempty },
      }),
    ),
  ],
};
