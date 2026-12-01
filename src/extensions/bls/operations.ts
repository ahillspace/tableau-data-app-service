import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.bls.gov";
const id = z.string().regex(/^[A-Z0-9_#-]{1,100}$/);
const input = z
  .strictObject({
    seriesIds: z
      .array(id)
      .min(1)
      .max(25)
      .refine((v) => new Set(v).size === v.length),
    startYear: z.int().min(1900).max(9999),
    endYear: z.int().min(1900).max(9999),
  })
  .refine((v) => v.endYear >= v.startYear && v.endYear - v.startYear < 10);
const series = z.object({
  seriesID: z.string(),
  data: z
    .array(
      z.object({
        year: z.string(),
        period: z.string(),
        periodName: z.string(),
        latest: z.string().optional(),
        value: z.string(),
        footnotes: z.array(z.object({ code: z.string().optional(), text: z.string().optional() })),
      }),
    )
    .max(1000),
});
const upstream = z.object({
  status: z.string(),
  responseTime: z.number().optional(),
  message: z.array(z.string()),
  Results: z.object({ series: z.array(series).max(25) }),
});
const output = upstream.extend({
  incomplete: z.boolean(),
  unresolvedSeriesIds: z.array(z.string()),
});
export const blsProvider: ProviderPackage = {
  id: "bls",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "bls.series.query",
      contractMajor: 1,
      description:
        "Read anonymous BLS v1 series in an explicit <=10-year window; retain messages, footnotes and unresolved series.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options: z.strictObject({}),
      input,
      output,
      example: { seriesIds: ["LNS14000000"], startYear: 2025, endYear: 2025 },
      errors: [
        "provider-http-error",
        "provider-rate-limited",
        "provider-invalid-response",
        "provider-response-too-large",
      ],
      async run(ctx) {
        const i = ctx.input;
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host,
            path: "/publicAPI/v1/timeseries/data/",
            method: "POST",
            headers: [
              ["content-type", "application/json"],
              ["accept", "application/json"],
            ],
            body: JSON.stringify({
              seriesid: i.seriesIds,
              startyear: String(i.startYear),
              endyear: String(i.endYear),
            }),
          }),
        );
        const p = upstream.safeParse(raw);
        if (
          !p.success ||
          p.data.status !== "REQUEST_SUCCEEDED" ||
          p.data.Results.series.some((s) => !i.seriesIds.includes(s.seriesID)) ||
          new Set(p.data.Results.series.map((s) => s.seriesID)).size !==
            p.data.Results.series.length
        )
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "BLS rejected the query or returned an unexpected response",
            { upstream: "may-have-been-sent" },
          );
        const unresolvedSeriesIds = i.seriesIds.filter(
          (id) => !p.data.Results.series.some((s) => s.seriesID === id && s.data.length > 0),
        );
        return {
          ...p.data,
          incomplete: p.data.message.length > 0 || unresolvedSeriesIds.length > 0,
          unresolvedSeriesIds,
        };
      },
    }),
  ],
};
