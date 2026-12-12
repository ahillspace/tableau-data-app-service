import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const fivetranSchemaSource = "https://fivetran.com/assets-docs/openapi/file_v1.json";
const host = "https://api.fivetran.com/v1";
const id = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(256);
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => v !== "." && v !== ".." && !/[\x00-\x1f]/.test(v));
const time = z.iso.datetime({ offset: true });
const page = {
  cursor: z.string().min(1).max(16384).optional(),
  limit: z.number().int().min(1).max(1000).default(100),
};
const group = z.object({
  id: z.string(),
  name: z.string().optional(),
  created_at: z.string().optional(),
});
const schedule = z.object({
  schedule_type: z.string().optional(),
  interval: z.number().int().optional(),
  cron: z.string().optional(),
  days_of_week: z.array(z.string()).optional(),
  time_of_day: z.string().optional(),
  time_zone: z.string().optional(),
});
const connection = z.object({
  id: z.string(),
  service: z.string().optional(),
  schema: z.string().optional(),
  group_id: z.string().optional(),
  paused: z.boolean().optional(),
  created_at: z.string().optional(),
  succeeded_at: z.string().nullable().optional(),
  failed_at: z.string().nullable().optional(),
  service_version: z.number().int().optional(),
  sync_frequency: z.number().int().nullable().optional(),
  daily_sync_time: z.string().nullable().optional(),
  schedule_type: z.string().optional(),
  schedule: schedule.optional(),
  status: z
    .object({
      setup_state: z.string().optional(),
      schema_status: z.string().optional(),
      sync_state: z.string().optional(),
      update_state: z.string().optional(),
      is_historical_sync: z.boolean().optional(),
      rescheduled_for: z.string().nullable().optional(),
    })
    .optional(),
});
const destination = z.object({
  id: z.string(),
  service: z.string().optional(),
  region: z.string().optional(),
  group_id: z.string().optional(),
  time_zone_offset: z.string().optional(),
  setup_status: z.string().optional(),
  daylight_saving_time_enabled: z.boolean().optional(),
});
const column = z.object({
  name_in_destination: z.string().optional(),
  enabled: z.boolean().optional(),
  hashed: z.boolean().optional(),
  is_primary_key: z.boolean().optional(),
  target_data_type: z.string().nullable().optional(),
});
const table = z.object({
  name_in_destination: z.string().optional(),
  enabled: z.boolean().optional(),
  sync_mode: z.string().optional(),
  supports_columns_config: z.boolean().optional(),
  supports_history_mode: z.boolean().optional(),
  parent_table: z.string().optional(),
  columns: z.record(z.string(), column).optional(),
});
const schemas = z.object({
  schema_change_handling: z.string().optional(),
  enable_new_by_default: z.boolean().optional(),
  row_filtering_supported: z.boolean().optional(),
  schemas: z.record(
    z.string(),
    z.object({
      name_in_destination: z.string().optional(),
      enabled: z.boolean().optional(),
      tables: z.record(z.string(), table),
    }),
  ),
});
const stage = z
  .object({ volume: z.number().nonnegative().nullable().optional() })
  .nullable()
  .optional();
const history = z.object({
  sync_id: z.string(),
  status: z.string(),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  stages: z.object({ extract: stage, process: stage, load: stage }),
});
const list = (row: z.ZodType) =>
  z.object({ items: z.array(row), next_cursor: z.string().optional() });
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  version2?: boolean;
};
const descriptors: Descriptor[] = [
  {
    name: "groups.list",
    path: "/groups",
    input: z.strictObject(page),
    output: list(group),
    example: {},
  },
  {
    name: "groups.get",
    path: "/groups/{groupId}",
    input: z.strictObject({ groupId: id }),
    output: group,
    example: { groupId: "example_group" },
  },
  {
    name: "connections.list",
    path: "/connections",
    input: z.strictObject({
      ...page,
      group_id: id.optional(),
      schema: z.string().min(1).max(512).optional(),
    }),
    output: list(connection),
    example: {},
    version2: true,
  },
  {
    name: "connections.get",
    path: "/connections/{connectionId}",
    input: z.strictObject({ connectionId: id }),
    output: connection,
    example: { connectionId: "example_connection" },
    version2: true,
  },
  {
    name: "destinations.list",
    path: "/destinations",
    input: z.strictObject(page),
    output: list(destination),
    example: {},
    version2: true,
  },
  {
    name: "destinations.get",
    path: "/destinations/{destinationId}",
    input: z.strictObject({ destinationId: id }),
    output: destination,
    example: { destinationId: "example_group" },
    version2: true,
  },
  {
    name: "connections.sync-history",
    path: "/connections/{connectionId}/sync-history",
    input: z
      .strictObject({
        connectionId: id,
        ...page,
        start_time: time.optional(),
        end_time: time.optional(),
      })
      .refine(
        (v) =>
          !v.start_time ||
          !v.end_time ||
          (Date.parse(v.end_time) > Date.parse(v.start_time) &&
            Date.parse(v.end_time) - Date.parse(v.start_time) <= 7 * 86400000),
        "History window must be positive and at most seven days",
      ),
    output: list(history),
    example: { connectionId: "example_connection" },
    version2: true,
  },
  {
    name: "connections.schemas",
    path: "/connections/{connectionId}/schemas",
    input: z.strictObject({ connectionId: id }),
    output: schemas,
    example: { connectionId: "example_connection" },
  },
  {
    name: "connections.columns",
    path: "/connections/{connectionId}/schemas/{schema}/tables/{table}/columns",
    input: z.strictObject({ connectionId: id, schema: name, table: name }),
    output: z.object({ columns: z.record(z.string(), column) }),
    example: { connectionId: "example_connection", schema: "public", table: "orders" },
  },
];
function operation(d: Descriptor) {
  const pathFields = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return defineOperation({
    name: `fivetran.${d.name}`,
    contractMajor: 1,
    description: `Read Fivetran ${d.name}; projected pipeline reporting, one bounded JSON response with explicit cursor and no replay.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options: z.strictObject({}),
    input: d.input,
    output: z.object({ code: z.literal("Success"), data: d.output }),
    example: d.example,
    errors: [
      "fivetran-http-error",
      "fivetran-rate-limited",
      "fivetran-invalid-response",
      "fivetran-response-too-large",
    ],
    async run({ input: supplied, upstream }) {
      const input = supplied as Record<string, unknown>;
      const path = d.path.replace(/\{([^}]+)\}/g, (_, k: string) =>
        encodeURIComponent(String(input[k])),
      );
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input))
        if (value !== undefined && !pathFields.includes(key)) query.set(key, String(value));
      const response = await upstream.request({
        host,
        method: "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [["accept", d.version2 ? "application/json;version=2" : "application/json"]],
      });
      const raw = await readProviderJson(response, "Fivetran");
      const parsed = z.object({ code: z.literal("Success"), data: d.output }).safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "fivetran-invalid-response",
          "Fivetran returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data;
    },
  });
}
export const fivetranProvider: ProviderPackage = {
  id: "fivetran",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
