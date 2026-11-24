import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const bases = {
  "earth-search": "https://earth-search.aws.element84.com/v1",
  "planetary-computer": "https://planetarycomputer.microsoft.com/api/stac/v1",
} as const;
const segment = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const options = z.strictObject({
  provider: z.enum(["earth-search", "planetary-computer"]),
  collection: segment,
});
const bbox = z
  .tuple([
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
  ])
  .refine((b) => b[0] < b[2] && b[1] < b[3], "Use an ordered non-antimeridian bounding box");
const search = z
  .strictObject({
    bbox,
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    limit: z.int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(16384).optional(),
  })
  .refine(
    (v) =>
      Date.parse(v.from) <= Date.parse(v.to) &&
      Date.parse(v.to) - Date.parse(v.from) <= 366 * 86400000,
    "Use an ordered interval at most 366 days",
  );
const item = z.object({
  id: segment,
  collection: segment,
  bbox: z.array(z.number()).min(4).max(6).optional(),
  properties: z.object({
    datetime: z.string().nullable(),
    start_datetime: z.string().optional(),
    end_datetime: z.string().optional(),
    platform: z.string().optional(),
    constellation: z.string().optional(),
    "eo:cloud_cover": z.number().min(0).max(100).optional(),
    gsd: z.number().nonnegative().optional(),
  }),
  assets: z
    .array(
      z.object({
        key: z.string(),
        roles: z.array(z.string()).max(32),
        type: z.string().optional(),
        title: z.string().optional(),
      }),
    )
    .max(1000),
});
function invalid() {
  return new ServiceError(
    502,
    "stac-invalid-response",
    "STAC returned invalid metadata or out-of-bound continuation",
    { upstream: "may-have-been-sent" },
  );
}
function project(value: unknown, collection: string) {
  const raw = z
    .object({
      type: z.literal("Feature"),
      id: segment,
      collection: segment,
      bbox: z.array(z.number()).optional(),
      properties: z.unknown(),
      assets: z.record(
        z.string(),
        z.object({
          roles: z.array(z.string()).max(32).optional(),
          type: z.string().optional(),
          title: z.string().optional(),
        }),
      ),
    })
    .safeParse(value);
  if (!raw.success || raw.data.collection !== collection) throw invalid();
  const result = item.safeParse({
    ...raw.data,
    assets: Object.entries(raw.data.assets).map(([key, a]) => ({
      key,
      roles: a.roles ?? [],
      type: a.type,
      title: a.title,
    })),
  });
  if (!result.success) throw invalid();
  return result.data;
}
async function read(c: ProviderContext, o: z.output<typeof options>, path: string) {
  return readProviderJson(
    await c.upstream.request({
      host: bases[o.provider],
      path,
      method: "GET",
      credentials: "omit",
      headers: [["accept", "application/geo+json, application/json"]],
    }),
    "STAC",
  );
}
function nextPath(next: string, o: z.output<typeof options>, params: URLSearchParams) {
  let u: URL;
  try {
    u = new URL(next);
  } catch {
    throw invalid();
  }
  const root = new URL(bases[o.provider] + "/search"),
    token = o.provider === "earth-search" ? "next" : "token";
  if (
    u.origin !== root.origin ||
    u.pathname !== root.pathname ||
    u.username ||
    u.password ||
    u.hash ||
    !u.searchParams.get(token) ||
    [...u.searchParams.keys()].some(
      (k) => ![...params.keys(), token].includes(k) || u.searchParams.getAll(k).length !== 1,
    )
  )
    throw invalid();
  for (const [k, v] of params) if (u.searchParams.get(k) !== v) throw invalid();
  return "/search" + u.search;
}
const common = {
  contractMajor: 1,
  requirements: { authentication: ["none"], connection: false },
  options,
  errors: [
    "stac-http-error",
    "stac-rate-limited",
    "stac-invalid-response",
    "stac-response-too-large",
  ],
} as const;
export const stacProvider: ProviderPackage = {
  id: "stac",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      ...common,
      name: "stac.collection.get",
      description: "Read the fixed public STAC collection metadata without links or assets",
      input: z.strictObject({}),
      example: {},
      output: z.object({
        id: segment,
        title: z.string().optional(),
        description: z.string(),
        license: z.string(),
        extent: z.object({
          spatial: z.object({ bbox: z.array(z.array(z.number()).min(4).max(6)).max(100) }),
          temporal: z.object({
            interval: z.array(z.tuple([z.string().nullable(), z.string().nullable()])).max(100),
          }),
        }),
      }),
      async run(c) {
        const schema = z.object({
          id: segment,
          title: z.string().optional(),
          description: z.string(),
          license: z.string(),
          extent: z.object({
            spatial: z.object({ bbox: z.array(z.array(z.number()).min(4).max(6)).max(100) }),
            temporal: z.object({
              interval: z.array(z.tuple([z.string().nullable(), z.string().nullable()])).max(100),
            }),
          }),
        });
        const parsed = schema.safeParse(
          await read(c, c.options, `/collections/${encodeURIComponent(c.options.collection)}`),
        );
        if (!parsed.success || parsed.data.id !== c.options.collection) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      ...common,
      name: "stac.item.get",
      description:
        "Read one fixed-collection imagery metadata item and asset-role summary; no asset URLs",
      input: z.strictObject({ id: segment }),
      example: { id: "example-item" },
      output: item,
      async run(c) {
        const result = project(
          await read(
            c,
            c.options,
            `/collections/${encodeURIComponent(c.options.collection)}/items/${encodeURIComponent(c.input.id)}`,
          ),
          c.options.collection,
        );
        if (result.id !== c.input.id) throw invalid();
        return result;
      },
    }),
    defineOperation({
      ...common,
      name: "stac.items.search",
      description:
        "Read one bounded public imagery metadata page in a fixed collection, bbox and datetime interval",
      input: search,
      example: {
        bbox: [-123.2, 44.9, -122.7, 45.2],
        from: "2025-06-01T00:00:00Z",
        to: "2025-07-01T00:00:00Z",
        limit: 1,
      },
      output: z.object({
        items: z.array(item).max(100),
        numberMatched: z.int().nonnegative().optional(),
        next: z.string().max(16384).nullable(),
      }),
      async run(c) {
        const params = new URLSearchParams({
          collections: c.options.collection,
          bbox: c.input.bbox.join(","),
          datetime: `${c.input.from}/${c.input.to}`,
          limit: String(c.input.limit),
        });
        const path = c.input.cursor
          ? nextPath(c.input.cursor, c.options, params)
          : "/search?" + params;
        const parsed = z
          .object({
            type: z.literal("FeatureCollection"),
            features: z.array(z.unknown()).max(c.input.limit),
            numberMatched: z.int().nonnegative().optional(),
            links: z
              .array(
                z.object({
                  rel: z.string(),
                  href: z.string().max(16384),
                  method: z.string().optional(),
                  body: z.unknown().optional(),
                }),
              )
              .max(100),
          })
          .safeParse(await read(c, c.options, path));
        if (!parsed.success) throw invalid();
        const links = parsed.data.links.filter((l) => l.rel === "next");
        if (links.length > 1) throw invalid();
        const next = links[0]?.href ?? null;
        if (next) {
          if ((links[0]?.method && links[0].method !== "GET") || links[0]?.body !== undefined)
            throw invalid();
          nextPath(next, c.options, params);
          if (next === c.input.cursor) throw invalid();
        }
        return {
          items: parsed.data.features.map((v) => project(v, c.options.collection)),
          ...(parsed.data.numberMatched === undefined
            ? {}
            : { numberMatched: parsed.data.numberMatched }),
          next,
        };
      },
    }),
  ],
};
