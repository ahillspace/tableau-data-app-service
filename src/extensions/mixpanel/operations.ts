import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const mixpanelRegions = {
  us: "https://mixpanel.com/api/query",
  eu: "https://eu.mixpanel.com/api/query",
  in: "https://in.mixpanel.com/api/query",
} as const;
const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const options = z.strictObject({
  region: z.enum(["us", "eu", "in"]).default("us"),
  projectId: numericId,
  workspaceId: numericId.optional(),
});
const text = z.string().min(1).max(16000);
const date = z.iso.date();
const dates = { from_date: date, to_date: date };
const dateOrder = (value: { from_date: string; to_date: string }) =>
  value.from_date <= value.to_date;
const analysis = z.enum(["general", "unique", "average"]);
const number = z.number().finite();
const insights = z
  .object({
    computed_at: z.string(),
    date_range: z.object({ from_date: z.string(), to_date: z.string() }),
    headers: z.array(z.string()),
    series: z.record(z.string(), z.json()),
  })
  .catchall(z.json());
const retention = z.record(
  date,
  z
    .object({ counts: z.array(number.int().nonnegative()), first: number.int().nonnegative() })
    .catchall(z.json()),
);
const counts = z
  .object({
    data: z.object({
      series: z.array(z.string()),
      values: z.record(z.string(), z.record(z.string(), number.nullable())),
    }),
    legend_size: z.number().int().nonnegative().optional(),
  })
  .catchall(z.json());
const propertyCounts = z.record(z.string(), z.object({ count: z.number().int().nonnegative() }));
type Request = {
  path: string;
  query: Record<string, unknown>;
  range?: { from_date: string; to_date: string } | undefined;
};
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  result: O,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
) {
  const output = z.object({
    httpStatus: z.number().int(),
    projectId: numericId,
    region: z.enum(["us", "eu", "in"]),
    range: z.object(dates).optional(),
    result,
  });
  return defineOperation({
    name: `mixpanel.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    input,
    output,
    example,
    errors: [
      "mixpanel-http-error",
      "mixpanel-rate-limited",
      "mixpanel-invalid-response",
      "mixpanel-response-too-large",
      "mixpanel-query-error",
    ],
    async run({ upstream, input, options }) {
      const req = request(input);
      const query = new URLSearchParams({
        project_id: String(options.projectId),
        ...(options.workspaceId === undefined ? {} : { workspace_id: String(options.workspaceId) }),
      });
      for (const [key, value] of Object.entries(req.query))
        if (value !== undefined)
          query.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
      const response = await upstream.request({
        host: mixpanelRegions[options.region],
        method: "GET",
        path: `${req.path}?${query}`,
        headers: [["accept", "application/json"]],
      });
      const body = await readProviderJson(response, "Mixpanel");
      if (
        body &&
        typeof body === "object" &&
        "error" in body &&
        typeof body.error === "string" &&
        body.error.length > 0
      )
        throw new ServiceError(502, "mixpanel-query-error", "Mixpanel refused the query", {
          upstream: "may-have-been-sent",
        });
      const parsed = result.safeParse(body);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "mixpanel-invalid-response",
          "Mixpanel returned an unexpected report envelope",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        projectId: options.projectId,
        region: options.region,
        ...(req.range ? { range: req.range } : {}),
        result: parsed.data as z.input<O>,
      };
    },
  });
}
const exampleDates = { from_date: "2026-01-01", to_date: "2026-01-07" };
export const mixpanelProvider: ProviderPackage = {
  id: "mixpanel",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "insights.query",
      z.strictObject({ bookmark_id: numericId }),
      insights,
      (query) => ({ path: "/insights", query }),
      { bookmark_id: 12345 },
      "Query a saved Insights report. Its saved configuration determines the range and breakdowns; preserves computed_at, headers, series and date_range.",
    ),
    operation(
      "retention.query",
      z
        .strictObject({
          ...dates,
          retention_type: z.enum(["birth", "compounded"]).default("birth"),
          born_event: text.optional(),
          event: text.optional(),
          born_where: text.optional(),
          where: text.optional(),
          interval: z.number().int().min(1).max(100).default(1),
          interval_count: z.number().int().min(1).max(100).optional(),
          unit: z.enum(["day", "week", "month"]).default("day"),
          unbounded_retention: z.boolean().default(false),
        })
        .refine(dateOrder, "from_date must not follow to_date")
        .refine(
          (value) => value.unit !== "day" || value.interval <= 90,
          "Daily retention interval must not exceed 90 days",
        ),
      retention,
      (input) => ({
        path: "/retention",
        query: input,
        range: { from_date: input.from_date, to_date: input.to_date },
      }),
      { ...exampleDates, born_event: "Signup", event: "Return" },
      "Read basic unsegmented cohort retention counts and first-cohort values for explicit dates. Does not return profiles or infer rates.",
    ),
    operation(
      "events.counts",
      z
        .strictObject({
          ...dates,
          events: z.array(text).min(1).max(100),
          type: analysis.default("general"),
          unit: z.enum(["day", "week", "month"]).default("day"),
        })
        .refine(dateOrder, "from_date must not follow to_date"),
      counts,
      ({ events, ...query }) => ({
        path: "/events",
        query: { ...query, event: events, format: "json" },
        range: { from_date: query.from_date, to_date: query.to_date },
      }),
      { ...exampleDates, events: ["Signup"] },
      "Read aggregate event count/unique/average series for explicit calendar dates. Event names are JSON-array encoded; missing dates remain missing.",
    ),
    operation(
      "events.names",
      z.strictObject({
        type: analysis.default("general"),
        limit: z.number().int().min(1).max(255).default(100),
      }),
      z.array(z.string()),
      (query) => ({ path: "/events/names", query }),
      { type: "general", limit: 100 },
      "Read a bounded current-month top-event-name list. This is not a complete event schema inventory and has no invented cursor.",
    ),
    operation(
      "properties.top",
      z.strictObject({ event: text, limit: z.number().int().min(1).max(100).default(10) }),
      propertyCounts,
      (query) => ({ path: "/events/properties/top", query }),
      { event: "Signup", limit: 10 },
      "Read top event-property names and counts. Does not query user profiles; the provider defines its top-property window.",
    ),
    operation(
      "properties.values",
      z.strictObject({
        event: text,
        name: text,
        limit: z.number().int().min(1).max(255).default(100),
      }),
      z.array(z.string()),
      (query) => ({ path: "/events/properties/values", query }),
      { event: "Signup", name: "plan", limit: 100 },
      "Read a bounded list of top values for one event property. Values can be sensitive; no profile or raw-event export is performed.",
    ),
  ],
};
