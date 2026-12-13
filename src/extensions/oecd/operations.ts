import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://sdmx.oecd.org/public/rest";
const id = z.string().regex(/^[A-Za-z0-9_@-]{1,150}$/);
const options = z.strictObject({
  agency: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  dataflow: id,
  version: z
    .string()
    .regex(/^(?:latest|\d+(?:\.\d+){0,2})$/)
    .default("latest"),
});
const dict = z.object({
  id: z.string(),
  name: z.string().optional(),
  values: z.array(z.object({ id: z.string(), name: z.string().optional() })),
});
const cell = z.union([z.string(), z.number(), z.null()]);
const upstream = z.object({
  meta: z.object({ prepared: z.string().optional() }).optional(),
  data: z.object({
    dataSets: z.array(z.object({ observations: z.record(z.string(), z.array(cell)) })).length(1),
    structure: z.object({
      dimensions: z.object({
        observation: z.array(dict),
        series: z.array(z.unknown()).max(0).optional(),
        dataset: z.array(z.unknown()).max(0).optional(),
      }),
      attributes: z.object({
        observation: z.array(dict),
        series: z.array(z.unknown()).max(0).optional(),
        dataSet: z.array(z.unknown()).max(0).optional(),
      }),
    }),
  }),
});
const period = z.string().regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]|Q[1-4]))?$/);
const input = z
  .strictObject({
    dimensions: z.array(z.array(id).min(1).max(10)).min(1).max(20),
    startPeriod: period,
    endPeriod: period,
  })
  .refine(
    (i) =>
      i.dimensions.reduce((a, d) => a * d.length, 1) <= 100 &&
      i.startPeriod.length === i.endPeriod.length &&
      i.startPeriod.includes("Q") === i.endPeriod.includes("Q") &&
      i.startPeriod <= i.endPeriod &&
      Number(i.endPeriod.slice(0, 4)) - Number(i.startPeriod.slice(0, 4)) < 5,
  );
const output = z.object({
  prepared: z.string().optional(),
  dimensions: z.array(dict),
  attributes: z.array(dict),
  observations: z
    .array(
      z.object({
        dimensions: z.record(z.string(), z.string()),
        value: cell,
        attributes: z.record(z.string(), cell),
      }),
    )
    .max(1000),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unsupported, oversized or inconsistent OECD SDMX-JSON response; narrow dimensions/time window",
    { upstream: "may-have-been-sent" },
  );
}
const flowOutput = z.object({
  data: z.object({
    dataflows: z
      .array(
        z.object({
          id: z.string(),
          agencyID: z.string(),
          version: z.string(),
          name: z.string().optional(),
          description: z.string().optional(),
          structure: z.string().optional(),
          annotations: z
            .array(
              z.object({
                id: z.string().optional(),
                type: z.string().optional(),
                title: z.string().optional(),
                text: z.string().nullish(),
                value: z.string().optional(),
              }),
            )
            .optional(),
        }),
      )
      .max(10),
  }),
});
export const oecdProvider: ProviderPackage = {
  id: "oecd",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "oecd.dataflows.get",
      contractMajor: 1,
      description:
        "Read fixed dataflow identity/version and provider annotations, including production/status notes, without following links.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options,
      input: z.strictObject({}),
      output: flowOutput,
      example: {},
      async run(ctx) {
        const o = ctx.options;
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host,
            path: `/dataflow/${o.agency}/${o.dataflow}/${o.version}?format=json-structure-2.0.0&references=none`,
            method: "GET",
          }),
        );
        const p = flowOutput.safeParse(raw);
        if (
          !p.success ||
          p.data.data.dataflows.some((d) => d.id !== o.dataflow || d.agencyID !== o.agency)
        )
          throw invalid();
        return p.data;
      },
    }),
    defineOperation({
      name: "oecd.data.query",
      contractMajor: 1,
      description:
        "Read one explicit dimension slice and <=5year window as decoded flat SDMX observations with attribute dictionaries; no wildcard dimensions.",
      requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
      options,
      input,
      output,
      example: {
        dimensions: [["A"], ["BRA"], ["B1GQ_R_GR"], ["PC"], ["NAAG_I"]],
        startPeriod: "2023",
        endPeriod: "2023",
      },
      errors: [
        "provider-http-error",
        "provider-rate-limited",
        "provider-invalid-response",
        "provider-response-too-large",
      ],
      async run(ctx) {
        const o = ctx.options;
        const i = ctx.input;
        const q = new URLSearchParams({
          startPeriod: i.startPeriod,
          endPeriod: i.endPeriod,
          format: "jsondata",
          dimensionAtObservation: "AllDimensions",
        });
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host,
            path: `/data/${o.agency},${o.dataflow}${o.version === "latest" ? "" : `,${o.version}`}/${i.dimensions.map((d) => d.join("+")).join(".")}?${q}`,
            method: "GET",
          }),
        );
        const p = upstream.safeParse(raw);
        if (!p.success) throw invalid();
        const d = p.data.data;
        const dimensions = d.structure.dimensions.observation;
        const attributes = d.structure.attributes.observation;
        const entries = Object.entries(d.dataSets[0]!.observations);
        if (
          entries.length > 1000 ||
          new Set(dimensions.map((d) => d.id)).size !== dimensions.length ||
          new Set(attributes.map((a) => a.id)).size !== attributes.length
        )
          throw invalid();
        const observations = entries.map(([key, values]) => {
          const indexes = key.split(":");
          if (indexes.length !== dimensions.length || values.length !== attributes.length + 1)
            throw invalid();
          const row: Record<string, string> = {};
          dimensions.forEach((d, n) => {
            const k = indexes[n]!;
            if (!/^\d+$/.test(k) || !d.values[Number(k)]) throw invalid();
            row[d.id] = d.values[Number(k)]!.id;
          });
          const attrs: Record<string, z.output<typeof cell>> = {};
          attributes.forEach((a, n) => {
            const v = values[n + 1]!;
            if (v === null) {
              attrs[a.id] = null;
            } else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && a.values[v])
              attrs[a.id] = a.values[v]!.id;
            else throw invalid();
          });
          const selectedDimensions = dimensions.filter((d) => d.id !== "TIME_PERIOD");
          if (
            selectedDimensions.length !== i.dimensions.length ||
            selectedDimensions.some((d, n) => !i.dimensions[n]!.includes(row[d.id]!))
          )
            throw invalid();
          const period = row.TIME_PERIOD;
          if (
            !period ||
            period.slice(0, i.startPeriod.length) < i.startPeriod ||
            period.slice(0, i.endPeriod.length) > i.endPeriod
          )
            throw invalid();
          return { dimensions: row, value: values[0]!, attributes: attrs };
        });
        return {
          ...(p.data.meta?.prepared ? { prepared: p.data.meta.prepared } : {}),
          dimensions,
          attributes,
          observations,
        };
      },
    }),
  ],
};
