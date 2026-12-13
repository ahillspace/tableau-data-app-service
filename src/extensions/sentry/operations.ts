import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const sentryRegions = {
  global: "https://sentry.io/api/0",
  us: "https://us.sentry.io/api/0",
  de: "https://de.sentry.io/api/0",
} as const;
const slug = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const id = z.string().regex(/^\d+$/);
const options = z.strictObject({
  organization: slug,
  region: z.enum(["global", "us", "de"]).default("us"),
});
const cursor = z
  .string()
  .min(1)
  .max(2048)
  .refine((v) => !/[\r\n\0]/.test(v));
const page = { per_page: z.number().int().min(1).max(100).default(25), cursor: cursor.optional() };
const text = z.string().max(2048);
const selectors = {
  project: z.array(slug).min(1).max(100).optional(),
  environment: z.array(z.string().min(1).max(256)).max(20).optional(),
};
const period = z
  .string()
  .regex(/^[1-9]\d{0,2}[dhmw]$/)
  .refine(
    (v) =>
      Number(v.slice(0, -1)) * ({ m: 1, h: 60, d: 1440, w: 10080 }[v.slice(-1)] ?? Infinity) <=
      129600,
    "Period cannot exceed 90 days",
  )
  .default("14d");
const project = z.object({
  id,
  slug,
  name: z.string(),
  platform: z.string().nullable().optional(),
  dateCreated: z.string().optional(),
  isMember: z.boolean().optional(),
});
const team = z.object({
  id,
  slug,
  name: z.string(),
  memberCount: z.number().int().nonnegative().optional(),
});
const issue = z.object({
  id: z.string(),
  shortId: z.string().nullable().optional(),
  title: z.string(),
  level: z.string(),
  status: z.string(),
  count: z.string(),
  userCount: z.number().int().nonnegative(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  project: z.object({ id, slug, name: z.string().optional() }).optional(),
  stats: z.record(z.string(), z.array(z.tuple([z.number(), z.number()]))).optional(),
});
const release = z.object({
  version: z.string(),
  shortVersion: z.string().optional(),
  dateCreated: z.string().nullable().optional(),
  dateReleased: z.string().nullable().optional(),
  newGroups: z.number().int().optional(),
  projects: z
    .array(
      z.object({
        id: z.union([id, z.number().int()]),
        slug,
        name: z.string(),
        platform: z.string().nullable().optional(),
      }),
    )
    .optional(),
});
const stats = z.object({
  start: z.string(),
  end: z.string(),
  intervals: z.array(z.string()).optional(),
  groups: z.array(
    z.object({
      by: z.record(z.string(), z.union([z.string(), z.number()])),
      totals: z.record(z.string(), z.number().int()),
      series: z.record(z.string(), z.array(z.number().int())).optional(),
    }),
  ),
});
function invalid(message: string) {
  return new ServiceError(502, "sentry-invalid-response", message, {
    upstream: "may-have-been-sent",
  });
}
/** Extract only opaque cursors; never follow a Link URL or change the configured authority. */
function continuation(headers: [string, string][], base: string, path: string) {
  const link = headers
    .filter(([k]) => k.toLowerCase() === "link")
    .map(([, v]) => v)
    .join(",");
  if (!link) return { nextCursor: null, hasMore: null };
  for (const part of link.split(/,\s*(?=<)/)) {
    if (!/;\s*rel="next"/.test(part)) continue;
    const match = /^\s*<([^>]+)>/.exec(part);
    if (!match) throw invalid("Sentry returned an invalid next-page link");
    let url: URL;
    try {
      url = new URL(match[1]!);
    } catch {
      throw invalid("Sentry returned an invalid next-page link");
    }
    const expected = new URL(`${base}${path}`);
    if (
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      url.username ||
      url.password
    )
      throw invalid("Sentry returned a next-page link outside the bound route");
    const results = /;\s*results="(true|false)"/.exec(part);
    if (!results) throw invalid("Sentry omitted the next-page results indicator");
    const available = results[1] === "true";
    const next = url.searchParams.get("cursor");
    if (available && !cursor.safeParse(next).success)
      throw invalid("Sentry returned an invalid next-page cursor");
    return { nextCursor: available ? next : null, hasMore: available };
  }
  return { nextCursor: null, hasMore: null };
}
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  tail: string,
  input: I,
  result: O,
  example: z.JSONType,
  description: string,
  paginated = true,
) {
  return defineOperation({
    name: `sentry.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextCursor: cursor.nullable(),
      hasMore: z.boolean().nullable(),
    }),
    example,
    errors: [
      "sentry-http-error",
      "sentry-rate-limited",
      "sentry-invalid-response",
      "sentry-response-too-large",
    ],
    async run({ upstream, input, options }) {
      const path = `/organizations/${options.organization}/${tail}/`;
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const value of v) query.append(k, String(value));
        else query.set(k, String(v));
      }
      const host = sentryRegions[options.region];
      const response = await upstream.request({
        method: "GET",
        host,
        path: `${path}?${query}`,
        headers: [["accept", "application/json"]],
      });
      const body = await readProviderJson(response, "Sentry");
      const parsed = result.safeParse(body);
      if (!parsed.success) throw invalid("Sentry returned an unexpected reporting response");
      return {
        httpStatus: response.status,
        result: parsed.data,
        ...(paginated
          ? continuation(response.headers, host, path)
          : { nextCursor: null, hasMore: null }),
      };
    },
  });
}
export const sentryProvider: ProviderPackage = {
  id: "sentry",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "projects.list",
      "projects",
      z.strictObject({ ...page, query: text.optional() }),
      z.array(project),
      {},
      "Read one page of organization project metadata without configuration or credentials.",
    ),
    operation(
      "teams.list",
      "teams",
      z.strictObject({ ...page, query: text.optional() }),
      z.array(team),
      {},
      "Read one page of team metadata without member identities or external mappings.",
    ),
    operation(
      "issues.list",
      "issues",
      z.strictObject({
        limit: z.number().int().min(1).max(100).default(25),
        cursor: cursor.optional(),
        ...selectors,
        statsPeriod: period,
        query: text.default("is:unresolved"),
        sort: z
          .enum(["date", "freq", "inbox", "new", "recommended", "trends", "user"])
          .default("date"),
        groupStatsPeriod: z.enum(["14d", "24h", "auto"]).optional(),
      }),
      z.array(issue),
      {},
      "Read one page of issue reporting fields; an explicit empty query includes all statuses, with native counts and optional trend series.",
    ),
    operation(
      "releases.list",
      "releases",
      z.strictObject({ ...page, ...selectors, query: text.optional() }),
      z.array(release),
      {},
      "Read release metadata and new issue counts without authors, commits or full release configuration.",
    ),
    operation(
      "events.counts",
      "stats_v2",
      z
        .strictObject({
          groupBy: z
            .array(z.enum(["outcome", "category", "reason", "project"]))
            .min(1)
            .max(4),
          field: z.enum(["sum(quantity)", "sum(times_seen)"]).default("sum(quantity)"),
          statsPeriod: period,
          interval: z.enum(["1h", "1d"]).default("1h"),
          project: z.array(id).min(1).max(100).optional(),
          category: z
            .enum([
              "error",
              "transaction",
              "attachment",
              "replay",
              "profile",
              "profile_duration",
              "profile_duration_ui",
              "profile_chunk",
              "profile_chunk_ui",
              "monitor",
            ])
            .optional(),
          outcome: z
            .enum([
              "accepted",
              "filtered",
              "rate_limited",
              "invalid",
              "abuse",
              "client_discard",
              "cardinality_limited",
            ])
            .optional(),
          reason: text.optional(),
        })
        .refine((v) => v.category !== undefined || v.groupBy.includes("category"), {
          message: "Filter by category or include category in groupBy",
          path: ["category"],
        }),
      stats,
      { groupBy: ["category", "outcome"], statsPeriod: "7d" },
      "Read native organization ingestion outcome counts and intervals; attachment quantity is bytes and project grouping can omit groups or series.",
      false,
    ),
  ],
};
