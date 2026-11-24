import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const segmentSchemaVersion = "74.1.0";
const origins = {
  us: "https://api.segmentapis.com",
  eu: "https://eu1.api.segmentapis.com",
} as const;
const id = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => v !== "." && v !== ".." && !/[\x00-\x1f]/.test(v));
const page = {
  count: z.number().int().min(1).max(1000).default(100),
  cursor: z.string().min(1).max(16384).optional(),
};
const pagination = z.object({
  current: z.string(),
  next: z.string().nullable().optional(),
  previous: z.string().nullable().optional(),
  totalEntries: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
const catalog = z.object({
  id: z.string(),
  name: z.string().optional(),
  slug: z.string().optional(),
  categories: z.array(z.string()).optional(),
  status: z.string().optional(),
  isCloudEventSource: z.boolean().optional(),
});
const source = z.object({
  id: z.string(),
  name: z.string().optional(),
  slug: z.string().optional(),
  workspaceId: z.string().optional(),
  enabled: z.boolean(),
  metadata: catalog.optional(),
  labels: z
    .array(z.object({ key: z.string(), value: z.string(), description: z.string().optional() }))
    .optional(),
});
const destination = z.object({
  id: z.string(),
  name: z.string().optional(),
  sourceId: z.string(),
  enabled: z.boolean(),
  metadata: catalog.optional(),
});
const warehouse = z.object({
  id: z.string(),
  workspaceId: z.string(),
  enabled: z.boolean(),
  metadata: catalog.optional(),
});
const warehouseV2 = z.object({
  id: z.string(),
  name: z.string().optional(),
  workspaceId: z.string(),
  enabled: z.boolean(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
});
const planType = z.enum(["ENGAGE", "LIVE", "PROPERTY_LIBRARY", "RULE_LIBRARY", "TEMPLATE"]);
const plan = z.object({
  id: z.string(),
  type: planType,
  name: z.string().optional(),
  slug: z.string().optional(),
  description: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
const rule = z.object({
  type: z.enum(["COMMON", "GROUP", "IDENTIFY", "PAGE", "SCREEN", "TRACK"]),
  key: z.string().optional(),
  jsonSchema: z.json(),
  version: z.number(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  deprecatedAt: z.string().optional(),
});
const list = (key: string, item: z.ZodType) => z.object({ [key]: z.array(item), pagination });
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  version?: 2;
};
const descriptors: Descriptor[] = [
  ...(["sources", "destinations", "warehouses"] as const).flatMap((resource): Descriptor[] => {
    const key = resource.slice(0, -1);
    const field = `${key}Id`;
    const shape =
      resource === "sources" ? source : resource === "destinations" ? destination : warehouse;
    return [
      {
        name: `${resource}.list`,
        path: `/${resource}`,
        input: z.strictObject(page),
        output: list(resource, shape),
        example: {},
      },
      {
        name: `${resource}.get`,
        path: `/${resource}/{${field}}`,
        input: z.strictObject({ [field]: id }),
        output: z.object({ [key]: shape }),
        example: { [field]: "example_id" },
      },
    ];
  }),
  {
    name: "warehouses.list-v2",
    path: "/warehouses",
    input: z.strictObject(page),
    output: list("warehouses", warehouseV2),
    example: {},
    version: 2,
  },
  {
    name: "warehouses.get-v2",
    path: "/warehouses/{warehouseId}",
    input: z.strictObject({ warehouseId: id }),
    output: z.object({ warehouse: warehouseV2 }),
    example: { warehouseId: "example_id" },
    version: 2,
  },
  {
    name: "tracking-plans.list",
    path: "/tracking-plans",
    input: z.strictObject({ ...page, type: planType.optional() }),
    output: list("trackingPlans", plan),
    example: {},
  },
  {
    name: "tracking-plans.get",
    path: "/tracking-plans/{trackingPlanId}",
    input: z.strictObject({ trackingPlanId: id }),
    output: z.object({ trackingPlan: plan }),
    example: { trackingPlanId: "example_id" },
  },
  {
    name: "tracking-plans.rules",
    path: "/tracking-plans/{trackingPlanId}/rules",
    input: z.strictObject({ trackingPlanId: id, ...page }),
    output: list("rules", rule),
    example: { trackingPlanId: "example_id" },
  },
  {
    name: "tracking-plans.sources",
    path: "/tracking-plans/{trackingPlanId}/sources",
    input: z.strictObject({ trackingPlanId: id, ...page }),
    output: list("sources", source),
    example: { trackingPlanId: "example_id" },
  },
];
function operation(d: Descriptor) {
  const fields = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return defineOperation({
    name: `segment.${d.name}`,
    contractMajor: 1,
    description: `Read Segment Public API ${d.name}, explicit resource media version and US/EU region; credentials/settings excluded, no ingestion or replay.`,
    requirements: { authentication: ["static"], connection: true },
    options: z.strictObject({ region: z.enum(["us", "eu"]).default("us") }),
    input: d.input,
    output: z.object({ data: d.output }),
    example: d.example,
    errors: [
      "segment-http-error",
      "segment-rate-limited",
      "segment-invalid-response",
      "segment-response-too-large",
    ],
    async run({ input: supplied, options, upstream }) {
      const input = supplied as Record<string, unknown>;
      const path = d.path.replace(/\{([^}]+)\}/g, (_, key: string) =>
        encodeURIComponent(String(input[key])),
      );
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input))
        if (value !== undefined && !fields.includes(key))
          query.set(key === "count" || key === "cursor" ? `pagination.${key}` : key, String(value));
      const response = await upstream.request({
        host: origins[options.region],
        method: "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [["accept", `application/vnd.segment.v${d.version ?? 1}+json`]],
      });
      const raw = await readProviderJson(response, "Segment");
      const parsed = z.object({ data: d.output }).safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "segment-invalid-response",
          "Segment returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data;
    },
  });
}
export const segmentProvider: ProviderPackage = {
  id: "segment",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
