import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.census.gov";
const dataset = z
  .string()
  .max(256)
  .regex(/^(?:\d{4}|timeseries)(?:\/[A-Za-z0-9][A-Za-z0-9_-]*){1,8}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/);
const example = { dataset: "2023/acs/acs5" };
const config = {
  contractMajor: 1,
  options: z.strictObject({}),
  errors: [
    "provider-http-error",
    "provider-rate-limited",
    "provider-response-too-large",
    "provider-invalid-response",
  ],
};
const accept: [string, string][] = [["accept", "application/json"]];
function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new ServiceError(
      502,
      "provider-invalid-response",
      "Census returned unexpected dataset metadata or rows",
      { upstream: "may-have-been-sent" },
    );
  return parsed.data;
}
function metadata<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  description: string,
  input: I,
  output: O,
  sample: z.JSONType,
  path: (input: z.output<I>) => string,
) {
  return defineOperation({
    ...config,
    name: "census." + name,
    description,
    input,
    output,
    example: sample,
    requirements: { apiHosts: [host], authentication: ["none", "static"], connection: true },
    async run({ input, upstream }) {
      return parse(
        output,
        await readProviderJson(
          await upstream.request({ host, path: path(input), method: "GET", headers: accept }),
        ),
      ) as z.input<O>;
    },
  });
}
const path = (d: string) => "/data/" + d;
const byDataset = z.strictObject({ dataset });
const variable = z.object({
  label: z.string().optional(),
  concept: z.string().optional(),
  predicateType: z.string().optional(),
  group: z.string().optional(),
  attributes: z.string().optional(),
  required: z.string().optional(),
  values: z.json().optional(),
  predicateOnly: z.boolean().optional(),
  limit: z.int().optional(),
  universe: z.string().optional(),
});
const group = z.object({
  name: z.string(),
  description: z.string().optional(),
  universe: z.string().optional(),
  "universe ": z.string().optional(),
});
const layer = z.object({
  name: z.string(),
  geoLevelDisplay: z.string(),
  referenceDate: z.string().optional(),
  requires: z.array(z.string()).optional(),
  wildcard: z.array(z.string()).optional(),
  optionalWithWCFor: z.string().optional(),
});
const operand = z.strictObject({
  level: z
    .string()
    .min(1)
    .max(180)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9 ,()./-]*$/),
  codes: z.union([
    z.literal("*"),
    z
      .array(z.string().regex(/^[A-Za-z0-9-]{1,30}$/))
      .min(1)
      .max(100),
  ]),
});
const geographic = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("hierarchy"),
    for: operand,
    in: z.array(operand).max(8).optional(),
  }),
  z.strictObject({
    kind: z.literal("ucgid"),
    ids: z
      .array(
        z
          .string()
          .min(1)
          .max(160)
          .regex(/^[A-Za-z0-9$()_-]+$/),
      )
      .min(1)
      .max(100),
  }),
]);
const special = new Set(["get", "for", "in", "ucgid", "key", "callback", "format"]);
const dataInput = z.strictObject({
  dataset,
  variables: z
    .array(identifier)
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length, "Repeat each variable only once"),
  geography: geographic,
  predicates: z
    .array(
      z.strictObject({
        name: identifier.refine((v) => !special.has(v.toLowerCase()), "Choose a dataset predicate"),
        value: z.string().min(1).max(512),
      }),
    )
    .max(32)
    .optional(),
});
const columns = z.array(z.string().min(1)).min(1);
const row = z.array(z.string().nullable());
const observations = z.object({
  status: z.enum(["ok", "no-data"]),
  columns: z.array(z.string()),
  rows: z.array(row),
});
function clause(v: z.output<typeof operand>) {
  return v.level + ":" + (v.codes === "*" ? "*" : v.codes.join(","));
}
export const censusProvider: ProviderPackage = {
  id: "census",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    metadata(
      "datasets.list",
      "Discover the published datasets and available geographic or time-series products for a vintage.",
      z.strictObject({ vintage: z.union([z.int().min(1790).max(9999), z.literal("timeseries")]) }),
      z.object({
        dataset: z.array(
          z.object({
            c_vintage: z.int().optional(),
            c_dataset: z.array(z.string()),
            title: z.string(),
            description: z.string().optional(),
            modified: z.string().optional(),
            temporal: z.string().optional(),
            c_isAvailable: z.boolean().optional(),
            c_isAggregate: z.boolean().optional(),
            c_isMicrodata: z.boolean().optional(),
            c_isCube: z.boolean().optional(),
          }),
        ),
      }),
      { vintage: 2023 },
      ({ vintage }) => "/data/" + vintage + ".json",
    ),
    metadata(
      "geographies.list",
      "Read available geographic summary levels, required parents and wildcard support.",
      byDataset,
      z.object({ fips: z.array(layer) }),
      example,
      ({ dataset }) => path(dataset) + "/geography.json",
    ),
    metadata(
      "groups.list",
      "List statistical table groups and their descriptions.",
      byDataset,
      z.object({ groups: z.array(group) }),
      example,
      ({ dataset }) => path(dataset) + "/groups.json",
    ),
    metadata(
      "groups.get",
      "Read variables, published descriptions and attribute names for one statistical table group.",
      z.strictObject({ dataset, group: identifier }),
      z.object({ variables: z.record(z.string(), variable) }),
      { ...example, group: "B01003" },
      ({ dataset, group }) => path(dataset) + "/groups/" + group + ".json",
    ),
    metadata(
      "variables.get",
      "Read a variable's label, predicate type, codes and associated attributes.",
      z.strictObject({ dataset, variable: identifier }),
      variable.extend({ name: z.string() }),
      { ...example, variable: "B01003_001E" },
      ({ dataset, variable }) => path(dataset) + "/variables/" + variable + ".json",
    ),
    defineOperation({
      ...config,
      name: "census.observations.query",
      description:
        "Read aggregate Census rows for a defined geography, preserving variable order and geographic codes.",
      requirements: { apiHosts: [host], authentication: ["static"], connection: true },
      input: dataInput,
      output: observations,
      example: {
        ...example,
        variables: ["NAME", "B01003_001E", "B01003_001M"],
        geography: {
          kind: "hierarchy",
          for: { level: "county", codes: "*" },
          in: [{ level: "state", codes: ["01"] }],
        },
      },
      async run({ upstream, input }) {
        const q = new URLSearchParams({ get: input.variables.join(",") }),
          geo = input.geography;
        if (geo.kind === "ucgid") q.set("ucgid", geo.ids.join(","));
        else {
          q.set("for", clause(geo.for));
          if (geo.in?.length) q.set("in", geo.in.map(clause).join(" "));
        }
        for (const { name, value } of input.predicates ?? []) q.append(name, value);
        const response = await upstream.request({
          host,
          path: path(input.dataset) + "?" + q,
          method: "GET",
          headers: accept,
        });
        if (response.status === 204) {
          response.body.destroy();
          return { status: "no-data" as const, columns: [], rows: [] };
        }
        const value = await readProviderJson(response);
        const [header, ...rows] = parse(z.tuple([columns], row), value);
        if (
          input.variables.some((name) => !header.includes(name)) ||
          rows.some((r) => r.length !== header.length)
        )
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "Census returned missing columns or inconsistent row widths",
            { upstream: "may-have-been-sent" },
          );
        return { status: "ok" as const, columns: header, rows };
      },
    }),
  ],
};
