import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const guid = z.guid(),
  qualified = z.string().min(1).max(1000);
const options = z.strictObject({
  origin: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.atlan\.com$/),
  connectionQualifiedName: qualified.optional(),
  glossaryQualifiedName: qualified.optional(),
  assetTypes: z
    .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/))
    .min(1)
    .max(20),
  lineageStartGuids: z.array(guid).max(50).default([]),
});
const paging = {
  offset: z.int().min(0).max(9999).default(0),
  limit: z.int().min(1).max(100).default(25),
};
const attrs = z.object({
  name: z.string().optional(),
  displayName: z.string().optional(),
  connectionQualifiedName: z.string().optional(),
  anchor: z
    .object({
      guid: z.string().optional(),
      uniqueAttributes: z.object({ qualifiedName: z.string() }),
    })
    .optional(),
});
const entity = z.object({
  guid,
  typeName: z.string(),
  status: z.string().optional(),
  attributes: attrs,
  depth: z.int().optional(),
});
const searchOutput = z.object({
  entities: z.array(entity).max(100),
  approximateCount: z.int().optional(),
  nextOffset: z.int().nullable(),
  hasMorePossible: z.boolean(),
  pageLimitReached: z.boolean(),
});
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
  "atlan-scope-mismatch",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "Atlan returned invalid catalog metadata",
    { upstream: "may-have-been-sent" },
  );
}
function missing(): never {
  throw new ServiceError(
    400,
    "invalid-input",
    "Configure the fixed connection/glossary or approved lineage seed required by this operation",
    { upstream: "not-sent" },
  );
}
function mismatch(): never {
  throw new ServiceError(
    403,
    "atlan-scope-mismatch",
    "Atlan returned metadata outside the configured catalog projection",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function post(c: ProviderContext, o: z.output<typeof options>, path: string, body: unknown) {
  return readProviderJson(
    await c.upstream.request({
      host: o.origin,
      path,
      method: "POST",
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json"],
      ],
      body: JSON.stringify(body),
    }),
  );
}
async function search(
  c: ProviderContext,
  o: z.output<typeof options>,
  i: { offset: number; limit: number; namePrefix?: string | undefined },
  glossary: boolean,
  exactGuid?: string,
) {
  const size = Math.min(i.limit, 10000 - i.offset);
  const scope = glossary ? o.glossaryQualifiedName : o.connectionQualifiedName;
  if (!scope) missing();
  const filters: unknown[] = [
    { term: { __state: "ACTIVE" } },
    { terms: { "__typeName.keyword": glossary ? ["AtlasGlossaryTerm"] : o.assetTypes } },
    { term: { [glossary ? "__glossary" : "connectionQualifiedName"]: scope } },
  ];
  if (i.namePrefix) filters.push({ prefix: { "name.keyword": i.namePrefix } });
  if (exactGuid) filters.push({ term: { __guid: exactGuid } });
  const p = parse(
    z.object({
      entities: z.array(entity).max(size),
      approximateCount: z.int().optional(),
    }),
    await post(c, o, "/api/meta/search/indexsearch", {
      dsl: {
        from: i.offset,
        size,
        track_total_hits: true,
        query: { bool: { filter: filters } },
        sort: [{ __guid: { order: "asc" } }],
      },
      attributes: glossary ? ["name", "anchor"] : ["name", "connectionQualifiedName"],
      excludeMeanings: true,
      excludeClassifications: true,
    }),
  );
  if (
    new Set(p.entities.map((e) => e.guid)).size !== p.entities.length ||
    p.entities.some((e) =>
      glossary
        ? e.typeName !== "AtlasGlossaryTerm" ||
          e.attributes.anchor?.uniqueAttributes.qualifiedName !== scope
        : !o.assetTypes.includes(e.typeName) || e.attributes.connectionQualifiedName !== scope,
    )
  )
    mismatch();
  if (p.entities.some((e) => e.status !== undefined && e.status !== "ACTIVE")) mismatch();
  const observedEnd = i.offset + p.entities.length;
  // Counts are approximate: a full page remains evidence of possible continuation.
  const more =
    p.entities.length === size ||
    (p.approximateCount !== undefined && p.approximateCount > observedEnd);
  return {
    ...p,
    nextOffset: more && p.entities.length > 0 && observedEnd < 10000 ? observedEnd : null,
    hasMorePossible: more,
    pageLimitReached: more && observedEnd >= 10000,
  };
}
export const atlanProvider: ProviderPackage = {
  id: "atlan",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "atlan.assets.search",
      contractMajor: 1,
      description:
        "One active-asset page in a fixed connection/type set with optional literal name prefix and narrow metadata attributes.",
      requirements,
      options,
      input: z.strictObject({ ...paging, namePrefix: z.string().min(1).max(200).optional() }),
      output: searchOutput,
      example: { offset: 0, limit: 25 },
      errors,
      run: (c) => search(c, c.options, c.input, false),
    }),
    defineOperation({
      name: "atlan.glossary.terms.search",
      contractMajor: 1,
      description:
        "One active glossary-term page in a fixed glossary qualified name, excluding definitions/custom attributes and arbitrary DSL.",
      requirements,
      options,
      input: z.strictObject({ ...paging, namePrefix: z.string().min(1).max(200).optional() }),
      output: searchOutput,
      example: { offset: 0, limit: 25 },
      errors,
      run: (c) => search(c, c.options, c.input, true),
    }),
    defineOperation({
      name: "atlan.lineage.list",
      contractMajor: 1,
      description:
        "Preflight one approved fixed-connection seed then one current lineage-list page at depth1; return only same-connection projected assets.",
      requirements,
      options,
      input: z.strictObject({ ...paging, seedGuid: guid, direction: z.enum(["INPUT", "OUTPUT"]) }),
      output: z.object({
        seedGuid: guid,
        direction: z.enum(["INPUT", "OUTPUT"]),
        depth: z.literal(1),
        entities: z.array(entity).max(100),
        excludedScopeCount: z.int(),
        hasMore: z.boolean(),
        nextOffset: z.int().nullable(),
        pageLimitReached: z.boolean(),
      }),
      example: {
        seedGuid: "00000000-0000-4000-8000-000000000001",
        direction: "INPUT",
        offset: 0,
        limit: 25,
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        if (!o.connectionQualifiedName || !o.lineageStartGuids.includes(i.seedGuid)) missing();
        const seed = await search(c, o, { offset: 0, limit: 1 }, false, i.seedGuid);
        if (seed.entities.length !== 1 || seed.entities[0]!.guid !== i.seedGuid) mismatch();
        const size = Math.min(i.limit, 10000 - i.offset);
        const p = parse(
          z.object({ entities: z.array(entity).max(size), hasMore: z.boolean() }),
          await post(c, o, "/api/meta/lineage/list", {
            guid: i.seedGuid,
            depth: 1,
            direction: i.direction,
            from: i.offset,
            size,
            attributes: ["name", "connectionQualifiedName"],
            excludeMeanings: true,
            excludeClassifications: true,
          }),
        );
        if (new Set(p.entities.map((e) => e.guid)).size !== p.entities.length) invalid();
        if (p.entities.some((e) => e.depth !== undefined && (e.depth < 0 || e.depth > 1)))
          invalid();
        const entities = p.entities.filter(
          (e) =>
            e.attributes.connectionQualifiedName === o.connectionQualifiedName &&
            o.assetTypes.includes(e.typeName),
        );
        return {
          seedGuid: i.seedGuid,
          direction: i.direction,
          depth: 1 as const,
          entities,
          excludedScopeCount: p.entities.length - entities.length,
          hasMore: p.hasMore,
          nextOffset:
            p.hasMore && p.entities.length > 0 && i.offset + p.entities.length < 10000
              ? i.offset + p.entities.length
              : null,
          pageLimitReached: p.hasMore && i.offset + p.entities.length >= 10000,
        };
      },
    }),
  ],
};
