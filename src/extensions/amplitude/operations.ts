import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const amplitudeRegions = {
  us: "https://amplitude.com/api",
  eu: "https://analytics.eu.amplitude.com/api",
} as const;
const options = z.strictObject({ region: z.enum(["us", "eu"]).default("us") });
const text = z.string().min(1).max(1024);
const date = z
  .string()
  .regex(/^\d{8}$/)
  .refine(
    (v) => z.iso.date().safeParse(`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}`).success,
    "Invalid calendar date",
  );
const range = {
  start: date,
  end: date,
  i: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(1),
};
const ordered = (v: { start: string; end: string }) =>
  v.start <= v.end &&
  (Date.parse(`${v.end.slice(0, 4)}-${v.end.slice(4, 6)}-${v.end.slice(6)}`) -
    Date.parse(`${v.start.slice(0, 4)}-${v.start.slice(4, 6)}-${v.start.slice(6)}`)) /
    86400000 <
    365;
const event = z.strictObject({
  event_type: text,
  filters: z
    .array(
      z.strictObject({
        subprop_type: z.enum(["event", "user"]),
        subprop_key: text,
        subprop_op: z.enum([
          "is",
          "is not",
          "contains",
          "does not contain",
          "less",
          "less or equal",
          "greater",
          "greater or equal",
          "set is",
          "set is not",
        ]),
        subprop_value: z.array(z.string()).max(100),
      }),
    )
    .max(20)
    .optional(),
});
const metric = z.number().finite().nullable();
const series = z.array(z.array(metric));
const users = z
  .object({
    data: z
      .object({ series, seriesMeta: z.array(z.json()), xValues: z.array(z.string()) })
      .catchall(z.json()),
  })
  .catchall(z.json());
const segmentation = z
  .object({
    data: z
      .object({
        series,
        seriesLabels: z.array(z.json()),
        xValues: z.array(z.string()),
        seriesCollapsed: z.array(z.json()).optional(),
      })
      .catchall(z.json()),
  })
  .catchall(z.json());
const retained = z
  .object({
    count: z.number().nonnegative(),
    outof: z.number().nonnegative(),
    incomplete: z.boolean(),
  })
  .catchall(z.json());
const retention = z
  .object({
    data: z
      .object({
        series: z.array(
          z
            .object({
              dates: z.array(z.string()),
              values: z.record(z.string(), z.array(retained)),
              combined: z.array(retained).optional(),
            })
            .catchall(z.json()),
        ),
        seriesMeta: z.array(z.json()).optional(),
      })
      .catchall(z.json()),
  })
  .catchall(z.json());
const cohorts = z.object({
  cohorts: z.array(
    z.object({
      id: text,
      name: z.string(),
      appId: z.number().int(),
      size: z.number().nonnegative(),
      archived: z.boolean().optional(),
      description: z.string().optional(),
      lastComputed: z.number().nullable().optional(),
    }),
  ),
});
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  path: string,
  input: I,
  result: O,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `amplitude.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["static"], connection: true },
    options,
    requiredApiHosts: ({ region }) => [amplitudeRegions[region]],
    input,
    output: z.object({ httpStatus: z.number().int(), region: z.enum(["us", "eu"]), result }),
    example,
    errors: [
      "amplitude-http-error",
      "amplitude-rate-limited",
      "amplitude-invalid-response",
      "amplitude-response-too-large",
      "amplitude-query-error",
    ],
    async run({ upstream, input, options }) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input as Record<string, unknown>))
        if (value !== undefined)
          query.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
      const response = await upstream.request({
        method: "GET",
        host: amplitudeRegions[options.region],
        path: `${path}?${query}`,
        headers: [["accept", "application/json"]],
      });
      const body = await readProviderJson(response, "Amplitude");
      if (body && typeof body === "object" && "error" in body)
        throw new ServiceError(502, "amplitude-query-error", "Amplitude refused the query", {
          upstream: "may-have-been-sent",
        });
      const parsed = result.safeParse(body);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "amplitude-invalid-response",
          "Amplitude returned an unexpected response",
          { upstream: "may-have-been-sent" },
        );
      return { httpStatus: response.status, region: options.region, result: parsed.data };
    },
  });
}
export const amplitudeProvider: ProviderPackage = {
  id: "amplitude",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "users.counts",
      "/2/users",
      z
        .strictObject({
          ...range,
          m: z.enum(["active", "new"]).default("active"),
          g: text.optional(),
        })
        .refine(ordered, "Date range must be ordered and at most 365 days"),
      users,
      { start: "20260101", end: "20260107" },
      "Read active or new user count series in the project's timezone; preserve native labels and intervals.",
    ),
    operation(
      "events.segmentation",
      "/2/events/segmentation",
      z
        .strictObject({
          ...range,
          e: event,
          m: z.enum(["uniques", "totals", "pct_dau", "average"]).default("uniques"),
          n: z.enum(["any", "active"]).optional(),
          g: text.optional(),
        })
        .refine(ordered, "Date range must be ordered and at most 365 days"),
      segmentation,
      { start: "20260101", end: "20260107", e: { event_type: "Signup" } },
      "Read one event's daily, weekly or monthly segmentation series and collapsed totals.",
    ),
    operation(
      "retention.query",
      "/2/retention",
      z
        .strictObject({
          ...range,
          se: event,
          re: event,
          rm: z.enum(["nday", "rolling", "nday_or_before"]).default("nday"),
          g: text.optional(),
        })
        .refine(ordered, "Date range must be ordered and at most 365 days"),
      retention,
      {
        start: "20260101",
        end: "20260107",
        se: { event_type: "_new" },
        re: { event_type: "_active" },
      },
      "Read cohort retention preserving native date labels, denominators and incomplete intervals.",
    ),
    operation(
      "cohorts.list",
      "/3/cohorts",
      z.strictObject({}),
      cohorts,
      {},
      "List discoverable cohort metadata without member identifiers, internal definitions, owners or sync configuration; availability depends on plan.",
    ),
  ],
};
