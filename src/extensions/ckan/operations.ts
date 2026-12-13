import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const origin = z.url({ abort: true }).refine((v) => {
  const u = new URL(v);
  return u.protocol === "https:" && u.origin === v;
});
const options = z.strictObject({ catalogOrigin: origin });
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const resource = z.object({
  id: z.string(),
  name: z.string().nullish(),
  format: z.string().nullish(),
  datastore_active: z.boolean().optional(),
});
const dataset = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string(),
  notes: z.string().nullish(),
  resources: z.array(resource),
  metadata_modified: z.string().optional(),
});
const value = z.union([
  z.string(),
  z
    .number()
    .finite()
    .refine(
      (value) => !Number.isInteger(value) || Number.isSafeInteger(value),
      "Use a string for integers outside the safe numeric range",
    ),
  z.boolean(),
  z.null(),
]);
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  output: O;
  example: z.JSONType;
  action: string;
  query(i: z.output<I>): Record<string, string>;
}) {
  return defineOperation({
    name: c.name,
    description: "Read one bounded CKAN catalog/DataStore action without following resource URLs.",
    contractMajor: 1,
    requirements: { authentication: ["none", "static"], connection: true },
    options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host: ctx.options.catalogOrigin,
          path: `/api/3/action/${c.action}?${new URLSearchParams(c.query(ctx.input))}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
        "Provider",
        { preserveUnsafeIntegers: c.action === "datastore_search" ? ["result", "records"] : false },
      );
      const envelope = z
        .object({ success: z.boolean(), result: z.unknown().optional() })
        .safeParse(raw);
      const result =
        envelope.success && envelope.data.success ? c.output.safeParse(envelope.data.result) : null;
      const requested = ctx.input as { limit?: number; rows?: number };
      const data = result?.success
        ? (result.data as { records?: unknown[]; results?: unknown[] })
        : undefined;
      if (
        !result?.success ||
        (data?.records && data.records.length > (requested.limit ?? 1000)) ||
        (data?.results && data.results.length > (requested.rows ?? 100))
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "CKAN action failed or returned an unexpected result",
          { upstream: "may-have-been-sent" },
        );
      return result.data as z.input<O>;
    },
  });
}
export const ckanProvider: ProviderPackage = {
  id: "ckan",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "ckan.datasets.search",
      action: "package_search",
      input: z.strictObject({
        query: z.string().max(1000).default(""),
        rows: z.int().min(1).max(100).default(20),
        start: z.int().nonnegative().max(100000).default(0),
      }),
      output: z.object({ count: z.int().nonnegative(), results: z.array(dataset).max(100) }),
      example: { query: "water", rows: 20 },
      query: (i) => ({ q: i.query, rows: String(i.rows), start: String(i.start), sort: "id asc" }),
    }),
    operation({
      name: "ckan.datasets.get",
      action: "package_show",
      input: z.strictObject({ id }),
      output: dataset,
      example: { id: "sample-dataset" },
      query: (i) => ({ id: i.id }),
    }),
    operation({
      name: "ckan.resources.get",
      action: "resource_show",
      input: z.strictObject({ id }),
      output: resource,
      example: { id: "resource-id" },
      query: (i) => ({ id: i.id }),
    }),
    operation({
      name: "ckan.datastore.search",
      action: "datastore_search",
      input: z.strictObject({
        resourceId: id,
        limit: z.int().min(1).max(1000).default(100),
        offset: z.int().nonnegative().max(100000).default(0),
        fields: z.array(id).min(1).max(50),
        filters: z.record(id, value).default({}),
      }),
      output: z.object({
        resource_id: z.string(),
        fields: z.array(z.object({ id: z.string(), type: z.string() })),
        records: z.array(z.record(z.string(), z.unknown())).max(1000),
        limit: z.int().nonnegative().optional(),
        total: z.int().nonnegative().optional(),
        total_was_estimated: z.boolean().optional(),
      }),
      example: { resourceId: "resource-id", fields: ["_id"], limit: 100 },
      query: (i) => ({
        resource_id: i.resourceId,
        limit: String(i.limit),
        offset: String(i.offset),
        fields: i.fields.join(","),
        filters: JSON.stringify(i.filters),
        sort: "_id asc",
        include_total: "true",
      }),
    }),
  ],
};
