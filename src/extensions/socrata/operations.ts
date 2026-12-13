import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const field = z.string().regex(/^[a-z][a-z0-9_]{0,99}$/);
const options = z.strictObject({
  catalogOrigin: z.url().refine((v) => {
    const u = new URL(v);
    return u.protocol === "https:" && u.origin === v;
  }),
  datasetId: z.string().regex(/^[a-z0-9]{4}-[a-z0-9]{4}$/),
});
const input = z.strictObject({
  fields: z.array(field).min(1).max(30),
  equals: z
    .record(
      field,
      z.union([
        z.string().max(500),
        z
          .number()
          .finite()
          .refine(
            (v) => !Number.isInteger(v) || Number.isSafeInteger(v),
            "Use a string for integers outside the safe numeric range",
          ),
        z.boolean(),
      ]),
    )
    .default({}),
  countBy: z.boolean().default(false),
  pageSize: z.int().min(1).max(1000).default(100),
  pageNumber: z.int().min(1).max(1000).default(1),
});
function quote(v: string | number | boolean) {
  return typeof v === "string" ? `'${v.replaceAll("'", "''")}'` : String(v);
}
const rows = z.array(z.record(z.string(), z.unknown())).max(1000);
export const socrataProvider: ProviderPackage = {
  id: "socrata",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "socrata.datasets.metadata",
      contractMajor: 1,
      description:
        "Read pinned dataset metadata and column types without following attachment URLs.",
      requirements: { authentication: ["none", "static"], connection: true },
      options,
      input: z.strictObject({}),
      output: z.object({
        id: z.string(),
        name: z.string(),
        columns: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            fieldName: z.string(),
            dataTypeName: z.string(),
          }),
        ),
      }),
      example: {},
      async run(ctx) {
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host: ctx.options.catalogOrigin,
            path: `/api/views/${ctx.options.datasetId}.json`,
            method: "GET",
          }),
        );
        const p = z
          .object({
            id: z.string(),
            name: z.string(),
            columns: z.array(
              z.object({
                id: z.number(),
                name: z.string(),
                fieldName: z.string(),
                dataTypeName: z.string(),
              }),
            ),
          })
          .safeParse(raw);
        if (!p.success || p.data.id !== ctx.options.datasetId)
          throw new ServiceError(502, "provider-invalid-response", "Unexpected Socrata metadata", {
            upstream: "may-have-been-sent",
          });
        return p.data;
      },
    }),
    defineOperation({
      name: "socrata.rows.query",
      contractMajor: 1,
      description:
        "Read a bounded SODA3 page using validated columns, equality filters and optional grouped count; no caller-supplied SoQL.",
      requirements: {
        authentication: ["static"],
        credentialPlacements: ["header"],
        connection: true,
      },
      options,
      input,
      output: z.strictObject({ rows, pageNumber: z.int(), limitReached: z.boolean() }),
      example: { fields: ["region"], countBy: true, pageSize: 100 },
      errors: [
        "provider-http-error",
        "provider-rate-limited",
        "provider-invalid-response",
        "provider-response-too-large",
      ],
      async run(ctx) {
        const i = ctx.input;
        const fields = i.fields.join(", ");
        const where = Object.entries(i.equals)
          .map(([k, v]) => `${k} = ${quote(v)}`)
          .join(" AND ");
        const query = `SELECT ${fields}${i.countBy ? ", count(*) AS row_count" : ""}${where ? ` WHERE ${where}` : ""}${i.countBy ? ` GROUP BY ${fields}` : ""} ORDER BY ${fields}`;
        const raw = await readProviderJson(
          await ctx.upstream.request({
            host: ctx.options.catalogOrigin,
            path: `/api/v3/views/${ctx.options.datasetId}/query.json`,
            method: "POST",
            headers: [
              ["content-type", "application/json"],
              ["accept", "application/json"],
            ],
            body: JSON.stringify({
              query,
              page: { pageSize: i.pageSize, pageNumber: i.pageNumber },
              includeSynthetic: false,
            }),
          }),
        );
        const p = rows.safeParse(raw);
        if (!p.success || p.data.length > i.pageSize)
          throw new ServiceError(502, "provider-invalid-response", "Unexpected Socrata rows", {
            upstream: "may-have-been-sent",
          });
        return {
          rows: p.data,
          pageNumber: i.pageNumber,
          limitReached: p.data.length === i.pageSize,
        };
      },
    }),
  ],
};
