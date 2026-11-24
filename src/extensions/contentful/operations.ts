import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const contentfulRegions = {
  us: "https://cdn.contentful.com",
  eu: "https://cdn.eu.contentful.com",
} as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const field = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const options = z
  .strictObject({
    region: z.enum(["us", "eu"]).default("us"),
    spaceId: id,
    environmentId: id,
    contentTypes: z
      .array(z.strictObject({ id, fields: z.array(field).min(1).max(20) }))
      .max(50)
      .default([]),
  })
  .refine(
    (v) => new Set(v.contentTypes.map((t) => t.id)).size === v.contentTypes.length,
    "Content type IDs must be unique",
  );
const scalar = z.union([z.string().max(32768), z.number().finite(), z.boolean(), z.null()]);
const value = z.union([scalar, z.array(scalar).max(100)]);
const entry = z.object({
  sys: z.object({
    id,
    type: z.literal("Entry"),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    locale: z.string().optional(),
    contentType: z.object({ sys: z.object({ id }) }),
  }),
  fields: z.record(z.string(), value).default({}),
});
const collection = z.object({
  total: z.number().int().nonnegative(),
  skip: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  items: z.array(entry).max(100),
});
const types = z.object({
  total: z.number().int().nonnegative(),
  skip: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  items: z
    .array(
      z.object({
        sys: z.object({
          id,
          type: z.literal("ContentType"),
          createdAt: z.string().optional(),
          updatedAt: z.string().optional(),
        }),
        name: z.string(),
        displayField: z.string().optional(),
        fields: z
          .array(
            z.object({
              id: field,
              name: z.string(),
              type: z.string(),
              localized: z.boolean().optional(),
              required: z.boolean().optional(),
            }),
          )
          .max(1000),
      }),
    )
    .max(100),
});
const page = {
  skip: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(100).default(50),
};
function operation(metadata: boolean, single = false) {
  return defineOperation({
    name: `contentful.${metadata ? "content-types.list" : single ? "entries.get" : "entries.list"}`,
    contractMajor: 1,
    description:
      "Read one bounded published-content page from a fixed Contentful space/environment with selected scalar fields and no linked expansion.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input: metadata
      ? z.strictObject(page)
      : single
        ? z.strictObject({
            contentType: id,
            entryId: id,
            locale: z
              .string()
              .regex(/^[A-Za-z0-9-]{1,35}$/)
              .optional(),
          })
        : z.strictObject({
            ...page,
            contentType: id,
            locale: z
              .string()
              .regex(/^[A-Za-z0-9-]{1,35}$/)
              .optional(),
          }),
    output: z.object({
      httpStatus: z.number().int(),
      result: z.union([collection, types]),
      nextSkip: z.number().int().nullable(),
    }),
    example: metadata
      ? {}
      : single
        ? { contentType: "article", entryId: "article123" }
        : { contentType: "article" },
    async run({ input, options, upstream }) {
      const v = input as {
        contentType?: string;
        entryId?: string;
        locale?: string;
        skip?: number;
        limit?: number;
      };
      const type = options.contentTypes.find((t) => t.id === v.contentType);
      if (!metadata && !type)
        throw new ServiceError(
          400,
          "contentful-type-not-allowed",
          "Select an operator-bound content type",
        );
      const params = new URLSearchParams({
        skip: String(single ? 0 : v.skip),
        limit: String(single ? 1 : v.limit),
        ...(!metadata
          ? {
              content_type: v.contentType!,
              include: "0",
              select: ["sys", ...type!.fields.map((f) => `fields.${f}`)].join(","),
              order: "sys.id",
              ...(v.entryId ? { "sys.id": v.entryId } : {}),
              ...(v.locale ? { locale: v.locale } : {}),
            }
          : {}),
      });
      const response = await upstream.request({
        host: contentfulRegions[options.region],
        path: `/spaces/${options.spaceId}/environments/${options.environmentId}/${metadata ? "content_types" : "entries"}?${params}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      if (response.status === 429) {
        response.body.destroy();
        const reset = response.headers.find(
          ([k]) => k.toLowerCase() === "x-contentful-ratelimit-reset",
        )?.[1];
        throw new ServiceError(
          429,
          "contentful-rate-limited",
          "Contentful rate limit reached; no retry was attempted",
          {
            upstream: "may-have-been-sent",
            upstreamStatus: 429,
            ...(reset && /^\d+$/.test(reset) && Number.isSafeInteger(Number(reset))
              ? { retryAfterSeconds: Number(reset) }
              : {}),
          },
        );
      }
      const raw = await readProviderJson(response, "Contentful");
      const parsed = (metadata ? types : collection).safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.items.length > (single ? 1 : v.limit!) ||
        parsed.data.skip !== (single ? 0 : v.skip)
      )
        throw new ServiceError(
          502,
          "contentful-invalid-response",
          "Contentful returned an unexpected bounded content response",
          { upstream: "may-have-been-sent" },
        );
      if (!metadata) {
        const data = collection.parse(parsed.data);
        for (const e of data.items) {
          if (e.sys.contentType.sys.id !== v.contentType || (v.entryId && e.sys.id !== v.entryId))
            throw new ServiceError(
              502,
              "contentful-content-mismatch",
              "Contentful returned a different entry/type",
              { upstream: "may-have-been-sent" },
            );
          e.fields = Object.fromEntries(
            Object.entries(e.fields).filter(([key]) => type!.fields.includes(key)),
          );
        }
        return {
          httpStatus: response.status,
          result: data,
          nextSkip:
            !single && data.skip + data.items.length < data.total && data.items.length
              ? data.skip + data.items.length
              : null,
        };
      }
      return {
        httpStatus: response.status,
        result: parsed.data,
        nextSkip:
          parsed.data.skip + parsed.data.items.length < parsed.data.total &&
          parsed.data.items.length
            ? parsed.data.skip + parsed.data.items.length
            : null,
      };
    },
  });
}
export const contentfulProvider: ProviderPackage = {
  id: "contentful",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(true), operation(false), operation(false, true)],
};
