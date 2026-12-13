import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const field = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const options = z.strictObject({
  layerBase: z.url({ abort: true }).refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      /^\/(?:[A-Za-z0-9_.~-]+\/)+FeatureServer\/\d+$/.test(u.pathname)
    );
  }),
  fields: z
    .array(field)
    .min(1)
    .max(30)
    .refine((v) => new Set(v).size === v.length),
});
const number = z
  .number()
  .finite()
  .refine(
    (v) => !Number.isInteger(v) || Number.isSafeInteger(v),
    "Use a string for integers outside the safe numeric range",
  );
const equals = z
  .record(field, z.union([z.string().max(500), number, z.null()]))
  .refine((v) => Object.keys(v).length <= 10);
const metadata = z.object({
  id: z.int(),
  name: z.string(),
  type: z.string(),
  objectIdField: field,
  maxRecordCount: z.int().positive(),
  capabilities: z.string(),
  supportsStatistics: z.boolean().optional(),
  advancedQueryCapabilities: z
    .object({
      supportsPagination: z.boolean().optional(),
      supportsOrderBy: z.boolean().optional(),
      supportsStatistics: z.boolean().optional(),
    })
    .optional(),
  fields: z.array(
    z.object({
      name: field,
      type: z.string(),
      alias: z.string().optional(),
      nullable: z.boolean().optional(),
      length: z.int().optional(),
    }),
  ),
});
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "arcgis-query-unsupported",
];
const requirements = { authentication: ["none"] as const, connection: false };
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "ArcGIS returned an invalid layer/query response",
    { upstream: "may-have-been-sent" },
  );
}
function unsupported(): never {
  throw new ServiceError(
    400,
    "arcgis-query-unsupported",
    "Layer capabilities or configured fields do not support this bounded query",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function meta(c: ProviderContext, o: z.output<typeof options>) {
  const p = parse(
    metadata,
    await readProviderJson(
      await c.upstream.request({ host: o.layerBase, path: "?f=json", method: "GET" }),
    ),
  );
  if (String(p.id) !== new URL(o.layerBase).pathname.split("/").at(-1)) invalid();
  if (
    !p.capabilities
      .split(",")
      .map((s) => s.trim())
      .includes("Query") ||
    o.fields.some((f) => !p.fields.some((m) => m.name === f))
  )
    unsupported();
  return p;
}
function where(filters: z.infer<typeof equals>, o: z.output<typeof options>) {
  if (Object.keys(filters).some((f) => !o.fields.includes(f))) unsupported();
  return (
    Object.entries(filters)
      .map(([f, v]) =>
        v === null
          ? `${f} IS NULL`
          : `${f} = ${typeof v === "string" ? "'" + v.replaceAll("'", "''") + "'" : String(v)}`,
      )
      .join(" AND ") || "1=1"
  );
}
export const arcgisfeaturesProvider: ProviderPackage = {
  id: "arcgis-features",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "arcgis-features.layer.get",
      contractMajor: 1,
      description: "Read fixed public FeatureServer layer fields and query capability metadata.",
      requirements,
      options,
      input: z.strictObject({}),
      output: metadata,
      example: {},
      errors,
      run: (c) => meta(c, c.options),
    }),
    defineOperation({
      name: "arcgis-features.rows.query",
      contractMajor: 1,
      description:
        "Preflight public layer metadata then one projected attribute-only page, with explicit transfer-limit status.",
      requirements,
      options,
      input: z.strictObject({
        equals: equals.default({}),
        offset: z.int().min(0).max(100000).default(0),
        limit: z.int().min(1).max(1000).default(100),
      }),
      output: z.object({
        fields: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.json())).max(1000),
        exceededTransferLimit: z.boolean().nullable(),
        nextOffset: z.int().nullable(),
        completion: z.enum(["complete", "more", "unknown", "bounded"]),
      }),
      example: { equals: {}, offset: 0, limit: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          w = where(i.equals, o),
          m = await meta(c, o);
        if (
          !m.advancedQueryCapabilities?.supportsPagination ||
          !m.advancedQueryCapabilities.supportsOrderBy ||
          !o.fields.includes(m.objectIdField)
        )
          unsupported();
        const limit = Math.min(i.limit, m.maxRecordCount);
        const q = new URLSearchParams({
          f: "json",
          where: w,
          outFields: o.fields.join(","),
          returnGeometry: "false",
          resultOffset: String(i.offset),
          resultRecordCount: String(limit),
          orderByFields: `${m.objectIdField} ASC`,
        });
        const p = parse(
          z.object({
            features: z.array(z.object({ attributes: z.record(z.string(), z.json()) })).max(limit),
            exceededTransferLimit: z.boolean().optional(),
          }),
          await readProviderJson(
            await c.upstream.request({ host: o.layerBase, path: `/query?${q}`, method: "GET" }),
            "Provider",
            { preserveUnsafeIntegers: ["features"] },
          ),
        );
        const rows = p.features.map((f) => {
          if (o.fields.some((k) => !Object.hasOwn(f.attributes, k))) invalid();
          return Object.fromEntries(o.fields.map((k) => [k, f.attributes[k]!]));
        });
        const ids = rows.map((r) => r[m.objectIdField]);
        if (
          ids.some((v) => typeof v !== "number" || !Number.isSafeInteger(v)) ||
          new Set(ids).size !== ids.length
        )
          invalid();
        const next = i.offset + rows.length;
        return {
          fields: o.fields,
          rows,
          exceededTransferLimit: p.exceededTransferLimit ?? null,
          nextOffset:
            p.exceededTransferLimit === true && rows.length > 0 && next <= 100000 ? next : null,
          completion:
            p.exceededTransferLimit === false
              ? ("complete" as const)
              : p.exceededTransferLimit === undefined
                ? ("unknown" as const)
                : rows.length === 0 || next > 100000
                  ? ("bounded" as const)
                  : ("more" as const),
        };
      },
    }),
    defineOperation({
      name: "arcgis-features.statistics.query",
      contractMajor: 1,
      description:
        "Preflight statistics support then one ungrouped scalar aggregation on an allowed numeric field; no arbitrary SQL.",
      requirements,
      options,
      input: z.strictObject({
        equals: equals.default({}),
        field,
        statistic: z.enum(["count", "sum", "min", "max", "avg"]),
      }),
      output: z.object({ field, statistic: z.string(), value: number.nullable() }),
      example: { equals: {}, field: "magnitude", statistic: "avg" },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          w = where(i.equals, o);
        if (!o.fields.includes(i.field)) unsupported();
        const m = await meta(c, o);
        if (
          !(m.supportsStatistics || m.advancedQueryCapabilities?.supportsStatistics) ||
          !m.fields.some(
            (f) =>
              f.name === i.field &&
              [
                "esriFieldTypeOID",
                "esriFieldTypeSmallInteger",
                "esriFieldTypeInteger",
                "esriFieldTypeSingle",
                "esriFieldTypeDouble",
                "esriFieldTypeBigInteger",
              ].includes(f.type),
          )
        )
          unsupported();
        const q = new URLSearchParams({
          f: "json",
          where: w,
          returnGeometry: "false",
          outStatistics: JSON.stringify([
            {
              statisticType: i.statistic,
              onStatisticField: i.field,
              outStatisticFieldName: "tdas_value",
            },
          ]),
        });
        const p = parse(
          z.object({
            features: z
              .array(z.object({ attributes: z.object({ tdas_value: number.nullable() }) }))
              .length(1),
            exceededTransferLimit: z.boolean().optional(),
          }),
          await readProviderJson(
            await c.upstream.request({ host: o.layerBase, path: `/query?${q}`, method: "GET" }),
            "Provider",
            { preserveUnsafeIntegers: ["features"] },
          ),
        );
        if (p.exceededTransferLimit) invalid();
        return {
          field: i.field,
          statistic: i.statistic,
          value: p.features[0]!.attributes.tdas_value,
        };
      },
    }),
  ],
};
