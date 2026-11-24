import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.openalex.org";
const empty = z.strictObject({});
const shortId = (prefix: string) =>
  z
    .string()
    .max(100)
    .regex(new RegExp(`^${prefix}[0-9]+$`));
const fullId = (prefix: string) =>
  z.string().regex(new RegExp(`^https://openalex\\.org/${prefix}[0-9]+$`));
const doi = z
  .string()
  .max(1000)
  .regex(/^10\.\d{4,9}\/[^\s]+$/);
const topic = z.object({ id: fullId("T"), display_name: z.string() });
const work = z.object({
  id: fullId("W"),
  doi: z.string().nullable(),
  display_name: z.string().nullable(),
  publication_year: z.int().nullable(),
  publication_date: z.string().nullable(),
  type: z.string(),
  cited_by_count: z.int().nonnegative(),
  open_access: z.object({ is_oa: z.boolean(), oa_status: z.string() }).optional(),
  authorships: z
    .array(
      z.object({
        author: z.object({
          id: fullId("A").nullable(),
          display_name: z.string().nullable(),
          orcid: z.string().nullable().optional(),
        }),
        author_position: z.string().optional(),
      }),
    )
    .optional(),
  primary_topic: topic.nullable().optional(),
  locations: z
    .array(
      z.object({
        doi: z.string().nullish(),
        source: z
          .object({ id: z.string(), display_name: z.string(), type: z.string().optional() })
          .nullable()
          .optional(),
      }),
    )
    .optional(),
  created_date: z.string().optional(),
  updated_date: z.string().optional(),
});
const author = z.object({
  id: fullId("A"),
  display_name: z.string(),
  orcid: z.string().nullable().optional(),
  works_count: z.int().nonnegative(),
  cited_by_count: z.int().nonnegative(),
  summary_stats: z
    .object({ "2yr_mean_citedness": z.number(), h_index: z.int(), i10_index: z.int() })
    .optional(),
});
const funder = z.object({
  id: fullId("F"),
  display_name: z.string(),
  works_count: z.int().nonnegative().optional(),
  cited_by_count: z.int().nonnegative().optional(),
  country_code: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  ids: z
    .object({
      openalex: z.string().optional(),
      doi: z.string().nullish(),
      ror: z.string().nullish(),
      crossref: z.string().nullish(),
    })
    .optional(),
});
const topicFull = topic.extend({
  description: z.string().nullable().optional(),
  works_count: z.int().nonnegative().optional(),
  cited_by_count: z.int().nonnegative().optional(),
  subfield: z.object({ id: z.string(), display_name: z.string() }).optional(),
  field: z.object({ id: z.string(), display_name: z.string() }).optional(),
  domain: z.object({ id: z.string(), display_name: z.string() }).optional(),
});
const page = {
  perPage: z.int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(20000).default("*"),
};
const meta = z.object({
  count: z.int().nonnegative(),
  per_page: z.int().positive(),
  next_cursor: z.string().max(20000).nullable(),
  cost_usd: z.number().nonnegative().optional(),
  db_response_time_ms: z.number().optional(),
});
const select = {
  works:
    "id,doi,display_name,publication_year,publication_date,type,cited_by_count,open_access,authorships,primary_topic,locations,created_date,updated_date",
  authors: "id,display_name,orcid,works_count,cited_by_count,summary_stats",
  topics: "id,display_name,description,works_count,cited_by_count,subfield,field,domain",
  funders: "id,display_name,works_count,cited_by_count,country_code,description,ids",
};
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected OpenAlex entity, identity or cursor response",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
  valid?(v: z.output<O>, i: z.output<I>): boolean;
}) {
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one compact OpenAlex research metadata response; preserve source IDs, citation counts and metering without following content/entity URLs.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["bearer"],
      connection: true,
      apiHosts: [host],
    },
    options: empty,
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
          host,
          path: c.path(ctx.input),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(raw);
      if (!p.success || (c.valid && !c.valid(p.data, ctx.input))) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
function search<O extends z.ZodType>(entity: "authors" | "topics" | "funders", schema: O) {
  return operation({
    name: `openalex.${entity}.search`,
    input: z.strictObject({ ...page, search: z.string().min(2).max(500) }),
    output: z.object({ meta, results: z.array(schema).max(100) }),
    example: {
      search:
        entity === "authors"
          ? "Ada Lovelace"
          : entity === "topics"
            ? "climate"
            : "National Science Foundation",
      perPage: 20,
    },
    path: (i) =>
      `/${entity}?${new URLSearchParams({ search: i.search, per_page: String(i.perPage), cursor: i.cursor, select: select[entity] })}`,
    valid: (v, i) => v.results.length <= i.perPage && v.meta.per_page === i.perPage,
  });
}
function get<O extends z.ZodType>(
  entity: "authors" | "topics" | "funders",
  prefix: string,
  schema: O,
  example: string,
) {
  return operation({
    name: `openalex.${entity}.get`,
    input: z.strictObject({ id: shortId(prefix) }),
    output: schema,
    example: { id: example },
    path: (i) => `/${entity}/${i.id}?${new URLSearchParams({ select: select[entity] })}`,
    valid: (v, i) => (v as { id: string }).id === `https://openalex.org/${i.id}`,
  });
}
export const openalexProvider: ProviderPackage = {
  id: "openalex",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "openalex.works.get",
      input: z.union([z.strictObject({ id: shortId("W") }), z.strictObject({ doi })]),
      output: work,
      example: { doi: "10.1038/nphys1170" },
      path: (i) =>
        `/works/${"doi" in i ? encodeURIComponent(`doi:${i.doi}`) : i.id}?${new URLSearchParams({ select: select.works })}`,
      valid: (v, i) =>
        "doi" in i
          ? v.doi?.toLowerCase() === `https://doi.org/${i.doi.toLowerCase()}` ||
            v.locations?.some(
              (l) => l.doi?.toLowerCase() === `https://doi.org/${i.doi.toLowerCase()}`,
            ) === true
          : v.id === `https://openalex.org/${i.id}`,
    }),
    operation({
      name: "openalex.works.search",
      input: z
        .strictObject({
          ...page,
          search: z.string().max(500).optional(),
          fromYear: z.int().min(1500).max(9999),
          untilYear: z.int().min(1500).max(9999),
          authorId: shortId("A").optional(),
          topicId: shortId("T").optional(),
          funderId: shortId("F").optional(),
          isOpenAccess: z.boolean().optional(),
        })
        .refine((i) => i.untilYear >= i.fromYear && i.untilYear - i.fromYear < 5),
      output: z.object({ meta, results: z.array(work).max(100) }),
      example: { search: "climate", fromYear: 2024, untilYear: 2025, perPage: 20 },
      path: (i) => {
        const filters = [`publication_year:${i.fromYear}-${i.untilYear}`];
        if (i.authorId) filters.push(`authorships.author.id:${i.authorId}`);
        if (i.topicId) filters.push(`topics.id:${i.topicId}`);
        if (i.funderId) filters.push(`funders.id:${i.funderId}`);
        if (i.isOpenAccess !== undefined) filters.push(`open_access.is_oa:${i.isOpenAccess}`);
        const q = new URLSearchParams({
          filter: filters.join(","),
          per_page: String(i.perPage),
          cursor: i.cursor,
          select: select.works,
          sort: "publication_date:desc",
        });
        if (i.search) q.set("search", i.search);
        return `/works?${q}`;
      },
      valid: (v, i) => v.results.length <= i.perPage && v.meta.per_page === i.perPage,
    }),
    search("authors", author),
    get("authors", "A", author, "A5023888391"),
    search("topics", topicFull),
    get("topics", "T", topicFull, "T11636"),
    search("funders", funder),
    get("funders", "F", funder, "F4320332161"),
  ],
};
