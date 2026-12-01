import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://data-api.ecb.europa.eu/service";
const cell = z.union([z.number(), z.string(), z.null()]);
const dictionary = z.object({
  id: z.string(),
  name: z.string().optional(),
  values: z.array(z.object({ id: z.string().optional(), name: z.string().optional() })),
});
const rawSchema = z.object({
  header: z.object({ prepared: z.string() }),
  structure: z.object({
    dimensions: z.object({
      series: z.array(dictionary),
      observation: z.array(dictionary).length(1),
    }),
    attributes: z.object({ series: z.array(dictionary), observation: z.array(dictionary) }),
  }),
  dataSets: z
    .array(
      z.object({
        series: z.record(
          z.string(),
          z.object({
            attributes: z.array(cell),
            observations: z.record(z.string(), z.array(cell)),
          }),
        ),
      }),
    )
    .length(1),
});
const output = z.object({
  prepared: z.string(),
  unresolvedCurrencies: z.array(z.string()),
  attributeDictionaries: z.object({
    series: z.array(dictionary),
    observation: z.array(dictionary),
  }),
  series: z
    .array(
      z.object({
        dimensions: z.record(z.string(), z.string()),
        attributes: z.record(z.string(), cell),
        observations: z
          .array(
            z.object({ date: z.string(), value: cell, attributes: z.record(z.string(), cell) }),
          )
          .max(367),
      }),
    )
    .max(5),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected ECB SDMX indexes, dimensions or observations",
    { upstream: "may-have-been-sent" },
  );
}
function decode(values: z.output<typeof cell>[], dicts: z.output<typeof dictionary>[]) {
  if (values.length !== dicts.length) throw invalid();
  const attrs: Record<string, z.output<typeof cell>> = {};
  dicts.forEach((d, n) => {
    const v = values[n]!;
    if (v === null) attrs[d.id] = null;
    else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && d.values[v]) {
      const value = d.values[v]!;
      attrs[d.id] = value.id ?? value.name ?? null;
    } else throw invalid();
  });
  return attrs;
}
export const ecbProvider: ProviderPackage = {
  id: "ecb",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "ecb.exchange-rates.query",
      contractMajor: 1,
      description:
        "Read bounded daily ECB spot-reference exchange rates denominated in EUR, preserving SDMX status/unit attributes and dictionaries.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options: z.strictObject({}),
      input: z
        .strictObject({
          currencies: z
            .array(z.string().regex(/^[A-Z]{3}$/))
            .min(1)
            .max(5)
            .refine((v) => new Set(v).size === v.length),
          startDate: z.iso.date(),
          endDate: z.iso.date(),
        })
        .refine((i) => {
          const d = Date.parse(i.endDate) - Date.parse(i.startDate);
          return d >= 0 && d <= 366 * 86400000;
        }),
      output,
      example: { currencies: ["USD"], startDate: "2025-01-02", endDate: "2025-01-03" },
      errors: [
        "provider-http-error",
        "provider-rate-limited",
        "provider-invalid-response",
        "provider-response-too-large",
      ],
      async run(ctx) {
        const i = ctx.input;
        const q = new URLSearchParams({
          startPeriod: i.startDate,
          endPeriod: i.endDate,
          format: "jsondata",
        });
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host,
            path: `/data/EXR/D.${i.currencies.join("+")}.EUR.SP00.A?${q}`,
            method: "GET",
          }),
        );
        const p = rawSchema.safeParse(raw);
        if (!p.success) throw invalid();
        const s = p.data.structure;
        const time = s.dimensions.observation[0]!;
        if (time.id !== "TIME_PERIOD") throw invalid();
        const entries = Object.entries(p.data.dataSets[0]!.series);
        if (entries.length > i.currencies.length) throw invalid();
        const series = entries.map(([key, v]) => {
          const indexes = key.split(":");
          if (indexes.length !== s.dimensions.series.length) throw invalid();
          const dimensions: Record<string, string> = {};
          s.dimensions.series.forEach((d, n) => {
            const k = indexes[n]!;
            const value = /^\d+$/.test(k) ? d.values[Number(k)]?.id : undefined;
            if (value === undefined) throw invalid();
            dimensions[d.id] = value;
          });
          if (
            dimensions.FREQ !== "D" ||
            dimensions.CURRENCY_DENOM !== "EUR" ||
            dimensions.EXR_TYPE !== "SP00" ||
            dimensions.EXR_SUFFIX !== "A" ||
            !i.currencies.includes(dimensions.CURRENCY!)
          )
            throw invalid();
          const observations = Object.entries(v.observations).map(([key, values]) => {
            const date = /^\d+$/.test(key) ? time.values[Number(key)]?.id : undefined;
            if (
              !date ||
              date < i.startDate ||
              date > i.endDate ||
              values.length !== s.attributes.observation.length + 1
            )
              throw invalid();
            return {
              date,
              value: values[0]!,
              attributes: decode(values.slice(1), s.attributes.observation),
            };
          });
          if (observations.length > 367) throw invalid();
          return {
            dimensions,
            attributes: decode(v.attributes, s.attributes.series),
            observations,
          };
        });
        return {
          prepared: p.data.header.prepared,
          unresolvedCurrencies: i.currencies.filter(
            (c) => !series.some((s) => s.dimensions.CURRENCY === c && s.observations.length > 0),
          ),
          attributeDictionaries: s.attributes,
          series,
        };
      },
    }),
  ],
};
