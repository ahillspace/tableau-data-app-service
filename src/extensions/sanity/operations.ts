import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const sanityApiVersion = "2025-02-19";
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const docId = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/)
  .refine(
    (v) => !v.startsWith("drafts.") && !v.startsWith("versions."),
    "Published document IDs only",
  );
const field = z.strictObject({
  name,
  path: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,4}$/),
});
const options = z
  .strictObject({
    projectId: z.string().regex(/^[a-z0-9]{1,32}$/),
    dataset: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    contentTypes: z
      .array(z.strictObject({ name, fields: z.array(field).min(1).max(20) }))
      .max(50)
      .default([]),
  })
  .refine(
    (v) =>
      new Set(v.contentTypes.map((t) => t.name)).size === v.contentTypes.length &&
      v.contentTypes.every((t) => new Set(t.fields.map((f) => f.name)).size === t.fields.length),
    "Types and projected field names must be unique",
  );
const scalar = z.union([z.string().max(32768), z.number().finite(), z.boolean(), z.null()]);
const filterScalar = scalar
  .refine(
    (v) => typeof v !== "string" || Array.from(v).length <= 1024,
    "Equality filters cannot exceed 1024 Unicode characters",
  )
  .refine(
    (v) => typeof v !== "number" || !Number.isInteger(v) || Number.isSafeInteger(v),
    "Use a string for integers outside the safe numeric range",
  );
const filters = z
  .array(z.strictObject({ field: name, value: filterScalar }))
  .max(10)
  .default([]);
const doc = z.object({
  _id: docId,
  _type: name,
  _createdAt: z.string().optional(),
  _updatedAt: z.string().optional(),
  fields: z.record(z.string(), z.union([scalar, z.array(scalar).max(100)])),
});
const list = z.strictObject({
  type: name,
  filters,
  after: docId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
const output = z.object({
  httpStatus: z.number().int(),
  documents: z.array(doc).max(100),
  count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  nextAfter: docId.nullable(),
  ms: z.number().nonnegative().optional(),
});
function operation(kind: "list" | "get" | "count") {
  return defineOperation({
    name: `sanity.documents.${kind}`,
    contractMajor: 1,
    description:
      "Query published scalar business content using generated GROQ, fixed project/dataset and operator-selected type/field paths.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input:
      kind === "list"
        ? list
        : kind === "get"
          ? z.strictObject({ type: name, id: docId })
          : z.strictObject({ type: name, filters }),
    output,
    example: kind === "get" ? { type: "article", id: "article123" } : { type: "article" },
    async run({ input, options, upstream }) {
      const v = input as {
        type: string;
        filters?: { field: string; value: z.output<typeof scalar> }[];
        after?: string;
        limit?: number;
        id?: string;
      };
      const type = options.contentTypes.find((t) => t.name === v.type);
      if (!type)
        throw new ServiceError(
          400,
          "sanity-type-not-allowed",
          "Select an operator-bound published content type",
        );
      const params: Record<string, z.JSONType> = { type: v.type };
      const predicates = [
        "_type == $type",
        '!(_id in path("drafts.**"))',
        '!(_id in path("versions.**"))',
      ];
      for (const [i, f] of (v.filters ?? []).entries()) {
        const allowed = type.fields.find((p) => p.name === f.field);
        if (!allowed)
          throw new ServiceError(
            400,
            "sanity-field-not-allowed",
            "Filter only an operator-projected field",
          );
        predicates.push(`${allowed.path} == $filter${i}`);
        params[`filter${i}`] = f.value;
      }
      if (v.after) {
        predicates.push("_id > $after");
        params.after = v.after;
      }
      if (v.id) {
        predicates.push("_id == $id");
        params.id = v.id;
      }
      const selector = `*[${predicates.join(" && ")}]`;
      const limit = kind === "get" ? 1 : (v.limit ?? 100);
      const query =
        kind === "count"
          ? `count(${selector})`
          : `${selector} | order(_id asc) [0...${kind === "get" ? 1 : limit + 1}]{_id,_type,_createdAt,_updatedAt,"fields":{${type.fields.map((f) => `${JSON.stringify(f.name)}:${f.path}`).join(",")}}}`;
      const response = await upstream.request({
        host: `https://${options.projectId}.api.sanity.io/v${sanityApiVersion}`,
        path: `/data/query/${options.dataset}?perspective=published&resultSourceMap=false`,
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json"],
        ],
        body: JSON.stringify({ query, params, returnQuery: false }),
      });
      const raw = await readProviderJson(response, "Sanity", {
        preserveUnsafeIntegers: ["result", null, "fields"],
      });
      const parsed = z
        .object({
          result:
            kind === "count"
              ? z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
              : z.array(doc).max(101),
          ms: z.number().nonnegative().optional(),
        })
        .safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "sanity-invalid-response",
          "Sanity returned an unexpected published-content result",
          { upstream: "may-have-been-sent" },
        );
      if (typeof parsed.data.result === "number")
        return {
          httpStatus: response.status,
          documents: [],
          count: parsed.data.result,
          nextAfter: null,
          ...(parsed.data.ms !== undefined ? { ms: parsed.data.ms } : {}),
        };
      const documents = parsed.data.result;
      if (
        documents.length > (kind === "get" ? 1 : limit + 1) ||
        documents.some(
          (d, index) =>
            d._type !== v.type ||
            (index > 0 && d._id <= documents[index - 1]!._id) ||
            (v.id && d._id !== v.id) ||
            (v.after && d._id <= v.after),
        )
      )
        throw new ServiceError(
          502,
          "sanity-content-mismatch",
          "Sanity returned content outside the requested report",
          { upstream: "may-have-been-sent" },
        );
      for (const d of documents)
        d.fields = Object.fromEntries(
          Object.entries(d.fields).filter(([key]) => type.fields.some((f) => f.name === key)),
        );
      const more = documents.length > limit;
      return {
        httpStatus: response.status,
        documents: documents.slice(0, limit),
        count: null,
        nextAfter: more ? documents[limit - 1]!._id : null,
        ...(parsed.data.ms !== undefined ? { ms: parsed.data.ms } : {}),
      };
    },
  });
}
export const sanityProvider: ProviderPackage = {
  id: "sanity",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("list"), operation("get"), operation("count")],
};
