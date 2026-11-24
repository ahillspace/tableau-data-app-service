import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody, readProviderText } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";
import { searchCatalogue, searchInput, searchOutput } from "./catalogue.ts";
import { decodeCube, invalidResponse, metadataSchema, observations, rowsSchema } from "./cube.ts";

const host = "https://ec.europa.eu/eurostat/api/dissemination";
const common = {
  contractMajor: 1,
  requirements: { apiHosts: [host], authentication: ["none"] as const },
  options: z.strictObject({}),
  errors: [
    "eurostat-http-error",
    "eurostat-rate-limited",
    "eurostat-invalid-response",
    "eurostat-response-too-large",
  ],
};
const period = z.string().regex(/^[0-9]{4}(?:[-A-Z0-9]{1,12})?$/);
const reserved = new Set([
  "format",
  "lang",
  "time",
  "time_period",
  "sincetimeperiod",
  "untiltimeperiod",
  "lasttimeperiod",
  "geolevel",
  "compressed",
  "flags",
]);
const dataInput = z
  .strictObject({
    dataset: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_]{0,63}$/),
    lang: z.enum(["en", "de", "fr"]).default("en"),
    filters: z
      .record(
        z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,31}$/)
          .refine((v) => !reserved.has(v)),
        z
          .array(z.string().regex(/^[A-Za-z0-9_.:+-]{1,64}$/))
          .min(1)
          .max(25),
      )
      .refine((v) => Object.keys(v).length <= 20)
      .default({}),
    geoLevel: z.enum(["aggregate", "country", "nuts1", "nuts2", "nuts3", "city"]).optional(),
    time: z
      .discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("latest"), count: z.int().min(1).max(100) }),
        z.strictObject({ kind: z.literal("periods"), values: z.array(period).min(1).max(25) }),
        z
          .strictObject({
            kind: z.literal("range"),
            since: period.optional(),
            until: period.optional(),
          })
          .refine((v) => Boolean(v.since || v.until)),
      ])
      .default({ kind: "latest", count: 1 }),
  })
  .refine(
    (v) => !v.geoLevel || !Object.hasOwn(v.filters, "geo"),
    "Use either geo filters or geoLevel",
  );

async function requestCube(ctx: ProviderContext, input: z.output<typeof dataInput>) {
  const q = new URLSearchParams({ format: "JSON", lang: input.lang });
  for (const [id, codes] of Object.entries(input.filters))
    for (const code of new Set(codes)) q.append(id, code);
  if (input.geoLevel) q.set("geoLevel", input.geoLevel);
  if (input.time.kind === "latest") q.set("lastTimePeriod", String(input.time.count));
  else if (input.time.kind === "periods")
    for (const period of new Set(input.time.values)) q.append("time", period);
  else {
    if (input.time.since) q.set("sinceTimePeriod", input.time.since);
    if (input.time.until) q.set("untilTimePeriod", input.time.until);
  }
  const response = await ctx.upstream.request({
    host,
    path: "/statistics/1.0/data/" + input.dataset + "?" + q,
    method: "GET",
    headers: [["accept", "application/json"]],
  });
  const raw =
    response.status === 413
      ? await readProviderJsonBody(response, "Eurostat")
      : await readProviderJson(response, "Eurostat");
  const warning = z.object({ warning: z.object({ label: z.string() }) }).safeParse(raw);
  if (warning.success && warning.data.warning.label.startsWith("ASYNCHRONOUS_RESPONSE"))
    throw new ServiceError(
      503,
      "eurostat-query-pending",
      "Eurostat is preparing this query. Check the same selection later.",
      { upstream: "may-have-been-sent", upstreamStatus: response.status },
    );
  if (response.status === 413)
    throw new ServiceError(
      422,
      "eurostat-query-too-large",
      "Eurostat rejected the size of this selection",
      { upstream: "may-have-been-sent", upstreamStatus: 413 },
    );
  if (warning.success) return invalidResponse();
  return decodeCube(raw, input.dataset);
}
const example = {
  dataset: "nama_10_gdp",
  filters: { geo: ["DE"], na_item: ["B1GQ"], unit: ["CP_MEUR"] },
  time: { kind: "latest", count: 2 },
};
export const eurostatProvider: ProviderPackage = {
  id: "eurostat",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      ...common,
      name: "eurostat.datasets.search",
      description:
        "Search translated Eurostat dataset and table titles or codes. Results include coverage, update dates and a bounded offset page.",
      input: searchInput,
      output: searchOutput,
      example: { query: "gross domestic product", lang: "en" },
      async run(ctx) {
        const response = await ctx.upstream.request({
          host,
          path: "/catalogue/toc/txt?lang=" + ctx.input.lang,
          method: "GET",
          headers: [["accept", "text/plain"]],
        });
        return searchCatalogue(await readProviderText(response, "Eurostat"), ctx.input);
      },
    }),
    defineOperation({
      ...common,
      name: "eurostat.datasets.describe",
      description:
        "Read the dimension order, category codes and translated labels for a filtered JSON-stat cube. Defaults to the latest available time period.",
      input: dataInput,
      output: metadataSchema,
      example,
      errors: [...common.errors, "eurostat-query-pending", "eurostat-query-too-large"],
      async run(ctx) {
        return (await requestCube(ctx, ctx.input)).metadata;
      },
    }),
    defineOperation({
      ...common,
      name: "eurostat.observations.query",
      description:
        "Retrieve up to 5,000 JSON-stat cells in dimension order, with numeric values, nulls, flags and source metadata.",
      input: dataInput,
      output: rowsSchema,
      example,
      errors: [...common.errors, "eurostat-query-pending", "eurostat-query-too-large"],
      async run(ctx) {
        return observations(await requestCube(ctx, ctx.input));
      },
    }),
  ],
};
