import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/);
const options = z.strictObject({
  apiBase: z.url({ abort: true }).refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !v.endsWith("/") &&
      (u.pathname === "/" || /^\/(?:[A-Za-z0-9_.~-]+\/?)*$/.test(u.pathname))
    );
  }),
  collectionId: name,
  fields: z
    .array(name)
    .min(1)
    .max(30)
    .refine((v) => new Set(v).size === v.length),
  cursorParameters: z
    .array(z.enum(["offset", "startIndex", "cursor", "token"]))
    .min(1)
    .max(4)
    .default(["offset"]),
});
const bbox = z
  .tuple([
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
  ])
  .refine((b) => b[0] <= b[2] && b[1] <= b[3]);
const link = z.object({
  rel: z.string(),
  href: z.string().max(16384),
  type: z.string().optional(),
});
const collection = z.object({
  id: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  itemType: z.string().optional(),
  crs: z.array(z.string()).optional(),
});
const input = z.strictObject({
  limit: z.int().min(1).max(1000).default(100),
  bbox: bbox.optional(),
  datetime: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().min(1).max(16384).optional(),
});
const requirements = { authentication: ["none"] as const, connection: false };
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "OGC server returned an invalid collection or unsafe continuation",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
function cursor(
  raw: string,
  o: z.output<typeof options>,
  route: string,
  q: URLSearchParams,
  current: string,
) {
  let u: URL;
  try {
    u = raw.startsWith("/collections/") ? new URL(o.apiBase + raw) : new URL(raw, current);
  } catch {
    invalid();
  }
  const expected = new URL(o.apiBase + route);
  if (
    u.origin !== expected.origin ||
    u.pathname !== expected.pathname ||
    u.username ||
    u.password ||
    u.hash
  )
    invalid();
  for (const [k, v] of q)
    if (u.searchParams.getAll(k).length !== 1 || u.searchParams.get(k) !== v) invalid();
  for (const [k] of u.searchParams)
    if (
      !q.has(k) &&
      (!o.cursorParameters.includes(k as "offset") || u.searchParams.getAll(k).length !== 1)
    )
      invalid();
  if (
    [...u.searchParams.keys()].some(
      (k) =>
        o.cursorParameters.includes(k as "offset") &&
        (u.searchParams.get(k)!.length > 4096 || !u.searchParams.get(k)),
    )
  )
    invalid();
  return route + u.search;
}
export const ogcfeaturesProvider: ProviderPackage = {
  id: "ogc-features",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "ogc-features.collections.list",
      contractMajor: 1,
      description:
        "One public collections document projected to IDs/titles/CRS; reports whether collection discovery itself is partial.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        collections: z.array(collection).max(1000),
        hasMoreCollections: z.boolean(),
      }),
      example: {},
      errors,
      async run(c) {
        const p = parse(
          z.object({
            collections: z.array(collection).max(1000),
            links: z.array(link).default([]),
          }),
          await readProviderJson(
            await c.upstream.request({
              host: c.options.apiBase,
              path: "/collections",
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        return {
          collections: p.collections,
          hasMoreCollections: p.links.some((l) => l.rel === "next"),
        };
      },
    }),
    defineOperation({
      name: "ogc-features.collection.get",
      contractMajor: 1,
      description: "Read the fixed public collection identity and CRS without following links.",
      requirements,
      options,
      input: z.strictObject({}),
      output: collection,
      example: {},
      errors,
      async run(c) {
        const p = parse(
          collection,
          await readProviderJson(
            await c.upstream.request({
              host: c.options.apiBase,
              path: `/collections/${c.options.collectionId}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (p.id !== c.options.collectionId) invalid();
        return p;
      },
    }),
    defineOperation({
      name: "ogc-features.items.query",
      contractMajor: 1,
      description:
        "One GeoJSON page with fixed local property projection, bounded core bbox/datetime filters and validated same-resource next link.",
      requirements,
      options,
      input,
      output: z.object({
        features: z
          .array(
            z.object({
              id: z.union([z.string(), z.number()]).optional(),
              properties: z.record(z.string(), z.json()),
            }),
          )
          .max(1000),
        numberMatched: z.union([z.int().nonnegative(), z.literal("unknown")]).optional(),
        numberReturned: z.int().nonnegative(),
        nextCursor: z.string().nullable(),
        hasMore: z.boolean(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          route = `/collections/${o.collectionId}/items`;
        const q = new URLSearchParams({
          limit: String(i.limit),
          ...(i.bbox ? { bbox: i.bbox.join(",") } : {}),
          ...(i.datetime ? { datetime: i.datetime } : {}),
        });
        const current = o.apiBase + route + "?" + q;
        const path = i.cursor ? cursor(i.cursor, o, route, q, current) : route + "?" + q;
        const p = parse(
          z.object({
            type: z.literal("FeatureCollection"),
            features: z
              .array(
                z.object({
                  type: z.literal("Feature"),
                  id: z.union([z.string(), z.number()]).optional(),
                  properties: z.record(z.string(), z.json()),
                }),
              )
              .max(i.limit),
            numberMatched: z.union([z.int().nonnegative(), z.literal("unknown")]).optional(),
            numberReturned: z.int().nonnegative().optional(),
            links: z.array(link).default([]),
          }),
          await readProviderJson(
            await c.upstream.request({
              host: o.apiBase,
              path,
              method: "GET",
              headers: [["accept", "application/geo+json"]],
            }),
          ),
        );
        if (p.numberReturned !== undefined && p.numberReturned !== p.features.length) invalid();
        const next = p.links.filter(
          (l) =>
            l.rel === "next" &&
            (!l.type ||
              l.type.split(";")[0] === "application/geo+json" ||
              l.type.split(";")[0] === "application/json"),
        );
        if (next.length > 1 || (next.length === 0 && p.links.some((l) => l.rel === "next")))
          invalid();
        const nextCursor = next[0] ? cursor(next[0].href, o, route, q, o.apiBase + path) : null;
        if (nextCursor) {
          const nextQuery = new URL(o.apiBase + nextCursor).searchParams;
          const currentQuery = new URL(o.apiBase + path).searchParams;
          if (
            nextQuery.size === currentQuery.size &&
            [...nextQuery].every(([key, value]) => currentQuery.get(key) === value)
          )
            invalid();
        }
        const features = p.features.map((f) => {
          if (o.fields.some((k) => !Object.hasOwn(f.properties, k))) invalid();
          return {
            ...(f.id !== undefined ? { id: f.id } : {}),
            properties: Object.fromEntries(o.fields.map((k) => [k, f.properties[k]!])),
          };
        });
        return {
          features,
          ...(p.numberMatched !== undefined ? { numberMatched: p.numberMatched } : {}),
          numberReturned: features.length,
          nextCursor,
          hasMore: nextCursor !== null,
        };
      },
    }),
  ],
};
