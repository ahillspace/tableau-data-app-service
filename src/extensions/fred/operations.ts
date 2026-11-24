import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.stlouisfed.org/fred";
const id = z.string().min(1).max(255);
const date = z.iso.date();
const period = { realtime_start: date.optional(), realtime_end: date.optional() };
const paging = {
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(1000).default(100),
};
const sort = z.enum(["asc", "desc"]).optional();
const metadata = {
  realtime_start: date.optional(),
  realtime_end: date.optional(),
  count: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  limit: z.int().nonnegative(),
};
const series = z
  .object({ id: z.string(), title: z.string(), frequency: z.string(), units: z.string() })
  .catchall(z.json());
const release = z.object({ id: z.int(), name: z.string() }).catchall(z.json());
const categories = z
  .object({ id: z.int(), name: z.string(), parent_id: z.int() })
  .catchall(z.json());
const seriesPage = z.object({ ...metadata, seriess: z.array(series) }).catchall(z.json());
const releasedPage = z.object({ ...metadata, releases: z.array(release) }).catchall(z.json());
type Dates = { realtime_start?: string | undefined; realtime_end?: string | undefined };
const validPeriod = (v: Dates) =>
  !v.realtime_start || !v.realtime_end || v.realtime_start <= v.realtime_end;

function get<I extends z.ZodType<Record<string, unknown>>, O extends z.ZodType>(
  name: string,
  path: string,
  description: string,
  input: I,
  output: O,
  example: z.JSONType,
) {
  return defineOperation({
    name: "fred." + name,
    description,
    contractMajor: 1,
    requirements: {
      apiHosts: [host],
      ownership: ["personal"],
      authentication: ["static"],
      connection: true,
    },
    options: z.strictObject({}),
    example,
    input,
    output,
    errors: [
      "provider-rate-limited",
      "provider-http-error",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run({ upstream, input }) {
      const q = new URLSearchParams({ file_type: "json" });
      for (const [name, value] of Object.entries(input))
        if (value !== undefined) q.set(name, String(value));
      const value = await readProviderJson(
        await upstream.request({
          host,
          path: path + "?" + q,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      if (!output.safeParse(value).success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "FRED returned an unexpected result",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}
const search = z
  .strictObject({
    ...paging,
    ...period,
    search_text: z.string().min(1).max(1000),
    search_type: z.enum(["full_text", "series_id"]).optional(),
    sort_order: sort,
    order_by: z
      .enum([
        "search_rank",
        "series_id",
        "title",
        "units",
        "frequency",
        "seasonal_adjustment",
        "realtime_start",
        "realtime_end",
        "last_updated",
        "observation_start",
        "observation_end",
        "popularity",
        "group_popularity",
      ])
      .optional(),
  })
  .refine(validPeriod, "Use an ordered real-time date range.");
const observationInput = z
  .strictObject({
    ...paging,
    ...period,
    series_id: id,
    observation_start: date.optional(),
    observation_end: date.optional(),
    sort_order: sort,
    units: z.enum(["lin", "chg", "ch1", "pch", "pc1", "pca", "cch", "cca", "log"]).optional(),
    frequency: z
      .enum([
        "d",
        "w",
        "bw",
        "m",
        "q",
        "sa",
        "a",
        "wef",
        "weth",
        "wew",
        "wetu",
        "wem",
        "wesu",
        "wesa",
        "bwew",
        "bwem",
      ])
      .optional(),
    aggregation_method: z.enum(["avg", "sum", "eop"]).optional(),
  })
  .refine(validPeriod, "Use an ordered real-time date range.")
  .refine(
    (i) => !i.observation_start || !i.observation_end || i.observation_start <= i.observation_end,
    "Use an ordered observation date range.",
  );
const seriesInput = z
  .strictObject({ series_id: id, ...period })
  .refine(validPeriod, "Use an ordered real-time date range.");
export const fredProvider: ProviderPackage = {
  id: "fred",
  apiMajor: API_MAJOR,
  version: "1.0.0",
  operations: [
    get(
      "series.search",
      "/series/search",
      "Find economic series by text or series ID.",
      search,
      seriesPage,
      { search_text: "consumer prices", limit: 10 },
    ),
    get(
      "series.get",
      "/series",
      "Read series units, frequency, coverage and update metadata.",
      seriesInput,
      z.object({ seriess: z.array(series) }).catchall(z.json()),
      { series_id: "GNPCA" },
    ),
    get(
      "series.observations",
      "/series/observations",
      "Read a page of dated observations as originally reported or known at a selected vintage.",
      observationInput,
      z
        .object({
          ...metadata,
          observations: z.array(
            z.object({ realtime_start: date, realtime_end: date, date, value: z.string() }),
          ),
        })
        .catchall(z.json()),
      { series_id: "GNPCA", observation_start: "2015-01-01", limit: 10 },
    ),
    get(
      "series.vintage-dates",
      "/series/vintagedates",
      "List dates on which a series changed or new observations were released.",
      z
        .strictObject({ series_id: id, ...period, ...paging, sort_order: sort })
        .refine(validPeriod, "Use an ordered real-time date range."),
      z.object({ ...metadata, vintage_dates: z.array(date) }).catchall(z.json()),
      { series_id: "GNPCA" },
    ),
    get(
      "categories.children",
      "/category/children",
      "Browse children of an exact category or the root.",
      z
        .strictObject({ category_id: z.int().nonnegative().default(0), ...period })
        .refine(validPeriod, "Use an ordered real-time date range."),
      z.object({ categories: z.array(categories) }),
      {},
    ),
    get(
      "categories.series",
      "/category/series",
      "List a page of series in a category.",
      z
        .strictObject({ category_id: z.int().nonnegative(), ...paging, ...period })
        .refine(validPeriod, "Use an ordered real-time date range."),
      seriesPage,
      { category_id: 125 },
    ),
    get(
      "releases.list",
      "/releases",
      "Read one page of economic data releases.",
      z
        .strictObject({ ...paging, ...period, sort_order: sort })
        .refine(validPeriod, "Use an ordered real-time date range."),
      releasedPage,
      {},
    ),
    get(
      "releases.series",
      "/release/series",
      "List series associated with a release.",
      z
        .strictObject({ release_id: z.int().positive(), ...paging, ...period })
        .refine(validPeriod, "Use an ordered real-time date range."),
      seriesPage,
      { release_id: 53 },
    ),
  ],
};
