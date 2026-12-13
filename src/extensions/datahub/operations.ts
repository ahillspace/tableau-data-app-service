import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const urn = z.string().min(1).max(4096);
const options = z
  .strictObject({
    origin: z.url({ abort: true }).refine((v) => {
      const u = new URL(v);
      return u.protocol === "https:" && u.origin === v;
    }),
    platformUrn: z.string().regex(/^urn:li:dataPlatform:[A-Za-z0-9_-]+$/),
    environment: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,31}$/)
      .default("PROD"),
    datasetUrns: z
      .array(urn)
      .min(1)
      .max(50)
      .refine((v) => new Set(v).size === v.length),
    maxSchemaFields: z.int().min(1).max(10000).default(1000),
  })
  .refine((o) =>
    o.datasetUrns.every(
      (u) => u.startsWith(`urn:li:dataset:(${o.platformUrn},`) && u.endsWith(`,${o.environment})`),
    ),
  );
const dataset = z.object({
  urn,
  type: z.literal("DATASET"),
  name: z.string(),
  platform: z.object({ urn, name: z.string() }),
});
const field = z.object({
  fieldPath: z.string(),
  nullable: z.boolean(),
  type: z.string(),
  nativeDataType: z.string().nullable().optional(),
});
const schema = z.object({
  name: z.string(),
  platformUrn: urn,
  version: z.number(),
  fields: z.array(field),
});
const paging = {
  start: z.int().min(0).max(9999).default(0),
  count: z.int().min(1).max(100).default(25),
};
const pageMeta = {
  nextStart: z.int().nullable(),
  nextCount: z.int().nullable(),
  hasMorePossible: z.boolean(),
  pageLimitReached: z.boolean(),
};
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "datahub-graphql-error",
  "datahub-scope-mismatch",
  "datahub-not-found",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "DataHub returned an invalid metadata response",
    { upstream: "may-have-been-sent" },
  );
}
function mismatch(): never {
  throw new ServiceError(
    403,
    "datahub-scope-mismatch",
    "DataHub metadata is outside the configured platform/environment selection",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
function inScope(d: z.output<typeof dataset>, o: z.output<typeof options>) {
  return (
    d.platform.urn === o.platformUrn &&
    d.urn.startsWith(`urn:li:dataset:(${o.platformUrn},`) &&
    d.urn.endsWith(`,${o.environment})`)
  );
}
function allowed(u: string, o: z.output<typeof options>) {
  if (!o.datasetUrns.includes(u))
    throw new ServiceError(
      400,
      "invalid-input",
      "Dataset URN is not in the configured approved selection",
      { upstream: "not-sent" },
    );
}
async function graphql(
  c: ProviderContext,
  o: z.output<typeof options>,
  query: string,
  variables: unknown,
) {
  const p = parse(
    z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }),
    await readProviderJson(
      await c.upstream.request({
        host: o.origin,
        path: "/api/graphql",
        method: "POST",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({ query, variables }),
      }),
    ),
  );
  if (p.errors?.length)
    throw new ServiceError(
      502,
      "datahub-graphql-error",
      "DataHub returned GraphQL errors; partial metadata was not treated as complete",
      { upstream: "may-have-been-sent" },
    );
  if (p.data === undefined || p.data === null) invalid();
  return p.data;
}
function check(d: z.output<typeof dataset> | null, u: string, o: z.output<typeof options>) {
  if (!d)
    throw new ServiceError(404, "datahub-not-found", "DataHub dataset is missing or not visible", {
      upstream: "may-have-been-sent",
    });
  if (d.urn !== u || !inScope(d, o)) mismatch();
  return parse(dataset, d);
}
function next(
  start: number,
  pageSize: number,
  total: number | null,
  returned: number,
  requested: number,
) {
  if (
    pageSize < 0 ||
    pageSize > requested ||
    returned > pageSize ||
    (pageSize === 0 && total !== null && start < total)
  )
    invalid();
  const more = total !== null ? start + pageSize < total : pageSize > 0;
  return {
    nextStart: more && start + pageSize < 10000 ? start + pageSize : null,
    nextCount:
      more && start + pageSize < 10000 ? Math.min(requested, 10000 - start - pageSize) : null,
    hasMorePossible: more,
    pageLimitReached: more && start + pageSize >= 10000,
  };
}

const fields = "urn type name platform { urn name }";
export const datahubProvider: ProviderPackage = {
  id: "datahub",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "datahub.datasets.search",
      contractMajor: 1,
      description:
        "One GraphQL dataset search page filtered to a fixed platform/environment, selecting identity/platform only.",
      requirements,
      options,
      input: z
        .strictObject({ ...paging, text: z.string().min(1).max(200).optional() })
        .refine((i) => i.start + i.count <= 10000),
      output: z.object({
        datasets: z.array(dataset).max(100),
        start: z.int(),
        count: z.int(),
        total: z.int(),
        ...pageMeta,
      }),
      example: { start: 0, count: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const query =
          "query DataAppSearch($input: SearchAcrossEntitiesInput!) { searchAcrossEntities(input:$input) { start count total searchResults { entity { urn type ... on Dataset { name platform { urn name } } } } } }";
        const p = parse(
          z.object({
            searchAcrossEntities: z.object({
              start: z.int(),
              count: z.int(),
              total: z.int().nonnegative(),
              searchResults: z.array(z.object({ entity: dataset })).max(i.count),
            }),
          }),
          await graphql(c, o, query, {
            input: {
              types: ["DATASET"],
              query: i.text
                ? '"' + i.text.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"'
                : "*",
              start: i.start,
              count: i.count,
              orFilters: [
                {
                  and: [
                    { field: "platform", values: [o.platformUrn], condition: "EQUAL" },
                    { field: "origin", values: [o.environment], condition: "EQUAL" },
                  ],
                },
              ],
            },
          }),
        );
        const r = p.searchAcrossEntities;
        if (r.start !== i.start || r.count < 0 || r.count > i.count) invalid();
        if (
          r.searchResults.some((r) => !inScope(r.entity, o)) ||
          new Set(r.searchResults.map((r) => r.entity.urn)).size !== r.searchResults.length
        )
          mismatch();
        return {
          datasets: r.searchResults.map((r) => r.entity),
          start: r.start,
          count: r.count,
          total: r.total,
          ...next(i.start, r.count, r.total, r.searchResults.length, i.count),
        };
      },
    }),
    defineOperation({
      name: "datahub.dataset.schema",
      contractMajor: 1,
      description:
        "One approved dataset schema projection, excluding schema text, descriptions, samples, ownership and sensitive attributes; local bounded field page.",
      requirements,
      options,
      input: z.strictObject({
        datasetUrn: urn,
        fieldOffset: z.int().min(0).max(10000).default(0),
        fieldLimit: z.int().min(1).max(100).default(25),
      }),
      output: z.object({
        dataset,
        schema: z
          .object({
            name: z.string(),
            platformUrn: urn,
            version: z.number(),
            fields: z.array(field).max(100),
            totalFields: z.int(),
            nextFieldOffset: z.int().nullable(),
          })
          .nullable(),
      }),
      example: {
        datasetUrn: "urn:li:dataset:(urn:li:dataPlatform:snowflake,analytics.reporting,PROD)",
        fieldOffset: 0,
        fieldLimit: 25,
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        allowed(i.datasetUrn, o);
        const p = parse(
          z.object({ dataset: dataset.extend({ schemaMetadata: schema.nullable() }).nullable() }),
          await graphql(
            c,
            o,
            `query DataAppSchema($urn:String!) { dataset(urn:$urn) { ${fields} schemaMetadata { name platformUrn version fields { fieldPath nullable type nativeDataType } } } }`,
            { urn: i.datasetUrn },
          ),
        );
        const d = check(p.dataset, i.datasetUrn, o);
        const s = p.dataset!.schemaMetadata;
        if (s && (s.platformUrn !== o.platformUrn || s.fields.length > o.maxSchemaFields))
          invalid();
        return {
          dataset: d,
          schema: s
            ? {
                name: s.name,
                platformUrn: s.platformUrn,
                version: s.version,
                fields: s.fields.slice(i.fieldOffset, i.fieldOffset + i.fieldLimit),
                totalFields: s.fields.length,
                nextFieldOffset:
                  i.fieldOffset + i.fieldLimit < s.fields.length
                    ? i.fieldOffset + i.fieldLimit
                    : null,
              }
            : null,
        };
      },
    }),
    defineOperation({
      name: "datahub.lineage.page",
      contractMajor: 1,
      description:
        "One direct dataset lineage page from an approved seed, with explicit excluded/filtered counts; no recursive traversal or query text.",
      requirements,
      options,
      input: z
        .strictObject({
          ...paging,
          datasetUrn: urn,
          direction: z.enum(["UPSTREAM", "DOWNSTREAM"]),
        })
        .refine((i) => i.start + i.count <= 10000),
      output: z.object({
        dataset,
        direction: z.enum(["UPSTREAM", "DOWNSTREAM"]),
        neighbors: z.array(dataset).max(100),
        total: z.int().nullable(),
        filteredByServer: z.int().nullable(),
        excludedScopeCount: z.int(),
        ...pageMeta,
      }),
      example: {
        datasetUrn: "urn:li:dataset:(urn:li:dataPlatform:snowflake,analytics.reporting,PROD)",
        direction: "UPSTREAM",
        start: 0,
        count: 25,
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        allowed(i.datasetUrn, o);
        const neighbor = z.object({
          urn,
          type: z.string(),
          name: z.string().optional(),
          platform: z.object({ urn, name: z.string() }).optional(),
        });
        const line = z.object({
          start: z.int().nullable().optional(),
          count: z.int().nullable().optional(),
          total: z.int().nonnegative().nullable().optional(),
          filtered: z.int().nonnegative().nullable().optional(),
          relationships: z
            .array(z.object({ degree: z.int(), entity: neighbor.nullable() }))
            .max(i.count),
        });
        const p = parse(
          z.object({ dataset: dataset.extend({ lineage: line.nullable() }).nullable() }),
          await graphql(
            c,
            o,
            `query DataAppLineage($urn:String!,$input:LineageInput!) { dataset(urn:$urn) { ${fields} lineage(input:$input) { start count total filtered relationships { degree entity { urn type ... on Dataset { name platform { urn name } } } } } } }`,
            {
              urn: i.datasetUrn,
              input: {
                direction: i.direction,
                start: i.start,
                count: i.count,
                separateSiblings: true,
                includeGhostEntities: false,
              },
            },
          ),
        );
        const d = check(p.dataset, i.datasetUrn, o),
          r = p.dataset!.lineage;
        if (!r) invalid();
        if (
          (r.start !== undefined && r.start !== null && r.start !== i.start) ||
          r.relationships.some((rel) => rel.degree !== 1)
        )
          invalid();
        if (r.count === undefined || r.count === null) invalid();
        const neighbors = r.relationships.flatMap((rel) => {
          if (rel.entity?.type !== "DATASET") return [];
          const d = parse(dataset, rel.entity);
          return inScope(d, o) ? [d] : [];
        });
        if (new Set(neighbors.map((d) => d.urn)).size !== neighbors.length) invalid();
        return {
          dataset: d,
          direction: i.direction,
          neighbors,
          total: r.total ?? null,
          filteredByServer: r.filtered ?? null,
          excludedScopeCount: r.relationships.length - neighbors.length,
          ...next(i.start, r.count, r.total ?? null, r.relationships.length, i.count),
        };
      },
    }),
  ],
};
