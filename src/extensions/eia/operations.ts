import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.eia.gov";
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const options = z.strictObject({
  route: z
    .string()
    .regex(/^[a-z0-9-]+(?:\/[a-z0-9-]+){0,7}$/)
    .max(300),
});
const total = z.union([z.string().regex(/^\d+$/), z.int().nonnegative()]);
const warning = { warning: z.string().optional(), description: z.string().optional() };
const node = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
});
const metadata = z.object({
  id: z.string(),
  name: z.string().optional(),
  routes: z.array(node).optional(),
  frequency: z
    .array(
      z.object({
        id: z.string(),
        description: z.string().optional(),
        query: z.string().optional(),
        format: z.string().optional(),
      }),
    )
    .optional(),
  facets: z.array(z.object({ id: z.string(), description: z.string().optional() })).optional(),
  data: z
    .record(z.string(), z.object({ alias: z.string().optional(), units: z.string().optional() }))
    .optional(),
  startPeriod: z.string().optional(),
  endPeriod: z.string().optional(),
  defaultDateFormat: z.string().optional(),
  defaultFrequency: z.string().optional(),
  ...warning,
});
const row = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
const period = z.string().regex(/^\d{4}(?:-Q[1-4]|-\d{2}(?:-\d{2}(?:T\d{2})?)?)?$/);
const queryInput = z
  .strictObject({
    frequency: z.enum(["annual", "quarterly", "monthly", "weekly", "daily", "hourly"]),
    data: z.array(identifier).min(1).max(10),
    facets: z.record(identifier, z.array(z.string().min(1).max(100)).min(1).max(20)).default({}),
    start: period,
    end: period,
    offset: z.int().nonnegative().max(1000000).default(0),
    length: z.int().min(1).max(1000).default(100),
    sort: z
      .array(z.strictObject({ column: identifier, direction: z.enum(["asc", "desc"]) }))
      .min(1)
      .max(8),
  })
  .refine(
    (i) =>
      i.start.length === i.end.length &&
      i.start <= i.end &&
      (!(i.start.includes("Q") || i.end.includes("Q")) ||
        (i.frequency === "quarterly" && i.start.includes("Q") && i.end.includes("Q"))) &&
      Object.keys(i.facets).length <= 10,
  );
function op<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  response: O;
  example: z.JSONType;
  suffix(i: z.output<I>): string;
  query?(i: z.output<I>): URLSearchParams;
  valid?(v: z.output<O>, i: z.output<I>): boolean;
}) {
  const output = z.object({ response: c.response, ...warning });
  return defineOperation({
    name: c.name,
    description:
      "Read one fixed-route EIA v2 metadata or data page, retaining provider units/periods and warning fields without request/key echoes.",
    contractMajor: 1,
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["query"],
      connection: true,
      apiHosts: [host],
    },
    options,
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
      const q = c.query?.(ctx.input);
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `/v2/${ctx.options.route}/${c.suffix(ctx.input)}${q ? `?${q}` : ""}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = output.safeParse(raw);
      if (
        !p.success ||
        (c.valid && !c.valid((p.data as { response: z.output<O> }).response, ctx.input))
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "EIA rejected the request or returned an unexpected response",
          { upstream: "may-have-been-sent" },
        );
      return p.data as z.input<typeof output>;
    },
  });
}
export const eiaProvider: ProviderPackage = {
  id: "eia",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    op({
      name: "eia.routes.metadata",
      input: z.strictObject({}),
      response: metadata,
      example: {},
      suffix: () => "",
    }),
    op({
      name: "eia.facets.list",
      input: z.strictObject({ facet: identifier }),
      response: z.object({
        totalFacets: total,
        facets: z
          .array(
            z.object({
              id: z.union([z.string(), z.number()]),
              name: z.string().optional(),
              alias: z.string().optional(),
            }),
          )
          .max(5000),
        ...warning,
      }),
      example: { facet: "sectorid" },
      suffix: (i) => `facet/${i.facet}/`,
    }),
    op({
      name: "eia.data.query",
      input: queryInput,
      response: z.object({
        total,
        dateFormat: z.string(),
        frequency: z.string(),
        data: z.array(row).max(1000),
        ...warning,
      }),
      example: {
        frequency: "monthly",
        data: ["price"],
        facets: { stateid: ["CO"], sectorid: ["RES"] },
        start: "2025-01",
        end: "2025-12",
        length: 12,
        sort: [
          { column: "period", direction: "asc" },
          { column: "stateid", direction: "asc" },
          { column: "sectorid", direction: "asc" },
        ],
      },
      suffix: () => "data/",
      query: (i) => {
        const q = new URLSearchParams({
          frequency: i.frequency,
          start: i.start,
          end: i.end,
          offset: String(i.offset),
          length: String(i.length),
        });
        for (const d of i.data) q.append("data[]", d);
        for (const [k, values] of Object.entries(i.facets))
          for (const value of values) q.append(`facets[${k}][]`, value);
        i.sort.forEach((s, n) => {
          q.set(`sort[${n}][column]`, s.column);
          q.set(`sort[${n}][direction]`, s.direction);
        });
        return q;
      },
      valid: (v, i) => v.frequency === i.frequency && v.data.length <= i.length,
    }),
  ],
};
