import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const uuid = z.guid();
const options = z.strictObject({
  apiBase: z.url().refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      /^\/(?:[A-Za-z0-9_-]+\/)*rest\/2\.0$/.test(u.pathname)
    );
  }),
  communityId: uuid,
  domainId: uuid,
  assetTypeIds: z
    .array(uuid)
    .min(1)
    .max(20)
    .refine((v) => new Set(v).size === v.length),
  relationTypeId: uuid.optional(),
});
const paging = {
  offset: z.int().min(0).max(10000).default(0),
  limit: z.int().min(1).max(100).default(25),
};
const ref = z.object({ id: uuid, name: z.string().optional() });
const asset = z.object({
  id: uuid,
  name: z.string(),
  displayName: z.string().optional(),
  domain: ref,
  type: ref,
  status: ref.optional(),
  createdOn: z.int().optional(),
  lastModifiedOn: z.int().optional(),
});
const domain = z.object({ id: uuid, name: z.string(), type: ref, community: ref });
const assetType = z.object({
  id: uuid,
  name: z.string(),
  publicId: z.string().optional(),
  parent: ref.nullable().optional(),
});
const relation = z.object({
  id: uuid,
  source: z.object({ id: uuid }),
  target: z.object({ id: uuid }),
  type: z.object({ id: uuid }),
});
const metadata = {
  offset: z.int(),
  limit: z.int(),
  total: z.int(),
  nextOffset: z.int().nullable(),
  hasMorePossible: z.boolean(),
  pageLimitReached: z.boolean(),
};
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["basic"] as const,
  connection: true,
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "collibra-scope-mismatch",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "Collibra returned an invalid catalog metadata response",
    { upstream: "may-have-been-sent" },
  );
}
function mismatch(): never {
  throw new ServiceError(
    403,
    "collibra-scope-mismatch",
    "Collibra metadata is outside the configured domain/type/community",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function get(c: ProviderContext, o: z.output<typeof options>, path: string) {
  return readProviderJson(
    await c.upstream.request({
      host: o.apiBase,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
  );
}
function checkAsset(a: z.output<typeof asset>, o: z.output<typeof options>) {
  if (a.domain.id !== o.domainId || !o.assetTypeIds.includes(a.type.id)) mismatch();
}
async function getAsset(c: ProviderContext, o: z.output<typeof options>, id: string) {
  const a = parse(asset, await get(c, o, `/assets/${id}`));
  if (a.id !== id) mismatch();
  checkAsset(a, o);
  return a;
}
function page<T>(schema: z.ZodType<T>, raw: unknown, i: { offset: number; limit: number }) {
  const p = parse(
    z.object({
      offset: z.int(),
      limit: z.int(),
      total: z.int(),
      results: z.array(schema).max(i.limit),
    }),
    raw,
  );
  if (p.offset !== i.offset || p.limit !== i.limit || p.total < -1) invalid();
  const more = p.total >= 0 ? i.offset + p.results.length < p.total : p.results.length === i.limit;
  return {
    ...p,
    nextOffset:
      more && p.results.length > 0 && i.offset + i.limit <= 10000 ? i.offset + i.limit : null,
    hasMorePossible: more,
    pageLimitReached: more && (p.results.length === 0 || i.offset + i.limit > 10000),
  };
}
export const collibraProvider: ProviderPackage = {
  id: "collibra",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "collibra.domains.list",
      contractMajor: 1,
      description:
        "One fixed-community domain metadata page, excluding attributes/owners/permissions and arbitrary routes.",
      requirements,
      options,
      input: z.strictObject(paging),
      output: z.object({ ...metadata, results: z.array(domain).max(100) }),
      example: { offset: 0, limit: 25 },
      errors,
      async run(c) {
        const q = new URLSearchParams({
          communityId: c.options.communityId,
          includeSubCommunities: "false",
          offset: String(c.input.offset),
          limit: String(c.input.limit),
          countLimit: "0",
        });
        const p = page(domain, await get(c, c.options, `/domains?${q}`), c.input);
        if (p.results.some((d) => d.community.id !== c.options.communityId)) mismatch();
        return p;
      },
    }),
    defineOperation({
      name: "collibra.assets.search",
      contractMajor: 1,
      description:
        "One fixed-domain/type name-filtered asset metadata page; configure glossary term types explicitly instead of guessing built-in IDs.",
      requirements,
      options,
      input: z.strictObject({
        ...paging,
        name: z.string().min(1).max(200).optional(),
        nameMatchMode: z.enum(["START", "END", "ANYWHERE", "EXACT"]).default("START"),
      }),
      output: z.object({ ...metadata, results: z.array(asset).max(100) }),
      example: { offset: 0, limit: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          q = new URLSearchParams({
            domainId: o.domainId,
            typeInheritance: "false",
            sortField: "ID",
            sortOrder: "ASC",
            offset: String(i.offset),
            limit: String(i.limit),
            countLimit: "0",
            ...(i.name ? { name: i.name, nameMatchMode: i.nameMatchMode } : {}),
          });
        for (const typeId of o.assetTypeIds) q.append("typeIds", typeId);
        const p = page(asset, await get(c, o, `/assets?${q}`), i);
        for (const a of p.results) checkAsset(a, o);
        return p;
      },
    }),
    defineOperation({
      name: "collibra.asset.get",
      contractMajor: 1,
      description:
        "One identity/type/status projection verified against the fixed domain and allowed asset types; no full asset attributes.",
      requirements,
      options,
      input: z.strictObject({ assetId: uuid }),
      output: asset,
      example: { assetId: "00000000-0000-4000-8000-000000000001" },
      errors,
      run: (c) => getAsset(c, c.options, c.input.assetId),
    }),
    defineOperation({
      name: "collibra.asset-type.get",
      contractMajor: 1,
      description:
        "One configured asset type identity/parent/public ID, without assignments or administrative changes.",
      requirements,
      options,
      input: z.strictObject({ assetTypeId: uuid }),
      output: assetType,
      example: { assetTypeId: "00000000-0000-4000-8000-000000000002" },
      errors,
      async run(c) {
        if (!c.options.assetTypeIds.includes(c.input.assetTypeId))
          throw new ServiceError(
            400,
            "invalid-input",
            "Asset type is outside the configured selection",
            { upstream: "not-sent" },
          );
        const p = parse(assetType, await get(c, c.options, `/assetTypes/${c.input.assetTypeId}`));
        if (p.id !== c.input.assetTypeId) mismatch();
        return p;
      },
    }),
    defineOperation({
      name: "collibra.relations.list",
      contractMajor: 1,
      description:
        "Preflight one fixed-domain asset then one page of configured relation-type ID edges; governance relations are not automatically technical lineage.",
      requirements,
      options,
      input: z.strictObject({
        ...paging,
        assetId: uuid,
        direction: z.enum(["outgoing", "incoming"]).default("outgoing"),
      }),
      output: z.object({ ...metadata, assetId: uuid, results: z.array(relation).max(100) }),
      example: {
        assetId: "00000000-0000-4000-8000-000000000001",
        direction: "outgoing",
        offset: 0,
        limit: 25,
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        if (!o.relationTypeId)
          throw new ServiceError(400, "invalid-input", "Configure one reviewed relationTypeId", {
            upstream: "not-sent",
          });
        await getAsset(c, o, i.assetId);
        const q = new URLSearchParams({
          relationTypeId: o.relationTypeId,
          ...(i.direction === "outgoing" ? { sourceId: i.assetId } : { targetId: i.assetId }),
          offset: String(i.offset),
          limit: String(i.limit),
          countLimit: "0",
        });
        const p = page(relation, await get(c, o, `/relations?${q}`), i);
        if (
          p.results.some(
            (r) =>
              r.type.id !== o.relationTypeId ||
              (i.direction === "outgoing" ? r.source.id : r.target.id) !== i.assetId,
          )
        )
          mismatch();
        return { ...p, assetId: i.assetId };
      },
    }),
  ],
};
