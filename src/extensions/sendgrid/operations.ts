import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const sendgridRegions = {
  global: "https://api.sendgrid.com/v3",
  eu: "https://api.eu.sendgrid.com/v3",
} as const;
const name = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => !/[\r\n\0]/.test(v));
const options = z.strictObject({
  region: z.enum(["global", "eu"]).default("global"),
  onBehalfOf: name.optional(),
});
const dates = {
  start_date: z.iso.date(),
  end_date: z.iso.date(),
  aggregated_by: z.enum(["day", "week", "month"]).default("day"),
};
const ordered = (v: { start_date: string; end_date: string }) =>
  v.start_date <= v.end_date && Date.parse(v.end_date) - Date.parse(v.start_date) <= 365 * 86400000;
const stats = z.array(
  z.object({
    date: z.iso.date(),
    stats: z.array(
      z.object({
        type: z.string().optional(),
        name: z.string().optional(),
        metrics: z.record(z.string(), z.number().finite().nonnegative()),
      }),
    ),
  }),
);
const paging = {
  limit: z.number().int().min(1).max(1000).default(50),
  offset: z.number().int().min(0).max(1000000).default(0),
};
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  path: string,
  input: I,
  result: O,
  example: z.JSONType,
  description: string,
  impersonate = true,
) {
  return defineOperation({
    name: `sendgrid.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextOffset: z.number().int().nullable(),
    }),
    example,
    errors: [
      "sendgrid-http-error",
      "sendgrid-rate-limited",
      "sendgrid-invalid-response",
      "sendgrid-response-too-large",
    ],
    async run({ upstream, input, options }) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const value of v) q.append(k, String(value));
        else q.set(k, String(v));
      }
      if (!impersonate && options.onBehalfOf)
        throw new ServiceError(
          400,
          "sendgrid-context-unsupported",
          "Subuser inventory requires an unimpersonated parent connection",
        );
      const response = await upstream.request({
        method: "GET",
        host: sendgridRegions[options.region],
        path: `${path}?${q}`,
        headers: [
          ["accept", "application/json"],
          ...(options.onBehalfOf ? [["on-behalf-of", options.onBehalfOf] as [string, string]] : []),
        ],
      });
      const raw = await readProviderJson(response, "SendGrid");
      const parsed = result.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "sendgrid-invalid-response",
          "SendGrid returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      const p = input as { limit?: number; offset?: number };
      if (Array.isArray(parsed.data) && p.limit !== undefined && parsed.data.length > p.limit)
        throw new ServiceError(
          502,
          "sendgrid-invalid-response",
          "SendGrid exceeded the requested page bound",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        result: parsed.data,
        nextOffset:
          Array.isArray(parsed.data) &&
          p.limit !== undefined &&
          p.offset !== undefined &&
          parsed.data.length === p.limit
            ? p.offset + p.limit
            : null,
      };
    },
  });
}
export const sendgridProvider: ProviderPackage = {
  id: "sendgrid",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "stats.global",
      "/stats",
      z
        .strictObject(dates)
        .refine(ordered, "Use an ordered date range of at most 366 inclusive days"),
      stats,
      { start_date: "2026-01-01", end_date: "2026-01-07" },
      "Read daily, weekly or monthly global email metrics for the authenticated or explicitly configured on-behalf-of account; not a parent-plus-subusers rollup.",
    ),
    operation(
      "stats.categories",
      "/categories/stats",
      z
        .strictObject({ ...dates, categories: z.array(name).min(1).max(10) })
        .refine(ordered, "Use an ordered date range of at most 366 inclusive days"),
      stats,
      { start_date: "2026-01-01", end_date: "2026-01-07", categories: ["newsletter"] },
      "Read metric series for explicitly selected categories, preserving provider date buckets and metric names; retention and stored-category limits apply.",
    ),
    operation(
      "categories.list",
      "/categories",
      z.strictObject({ ...paging, category: name.optional() }),
      z.array(z.object({ category: z.string() })),
      {},
      "List one offset page of category names with optional prefix search; names can be organization-specific.",
    ),
    operation(
      "subusers.list",
      "/subusers",
      z.strictObject({
        ...paging,
        username: name.optional(),
        region: z.enum(["all", "global", "eu"]).default("all"),
        include_region: z.literal(true).default(true),
      }),
      z.array(
        z.object({
          id: z.number().int(),
          username: z.string(),
          disabled: z.boolean(),
          region: z.enum(["global", "eu"]).optional(),
        }),
      ),
      {},
      "Read parent-authorized subuser metadata without contact email addresses; does not create or change accounts.",
      false,
    ),
    operation(
      "scopes.get",
      "/scopes",
      z.strictObject({}),
      z.object({ scopes: z.array(z.string()) }),
      {},
      "Read scopes of the authenticating API key without retrieving any key material or modifying permissions.",
    ),
  ],
};
