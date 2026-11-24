import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const airbyteSchemaSource =
  "https://github.com/airbytehq/airbyte-platform/blob/63d665f6442d2b821fe3ed2a33b209c1b4132da3/airbyte-api/server-api/src/main/openapi/api_sdk.yaml";
const host = "https://api.airbyte.com/v1";
const id = z.uuid();
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const page = {
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(2147483647).default(0),
};
const workspaceIds = z.array(id).min(1).max(100).optional();
const inventory = { ...page, workspaceIds, includeDeleted: z.boolean().default(false) };
const jobType = z.enum(["sync", "reset", "refresh", "clear"]);
const jobStatus = z.enum([
  "pending",
  "queued",
  "running",
  "incomplete",
  "failed",
  "succeeded",
  "cancelled",
]);
const syncMode = z.enum([
  "full_refresh_overwrite",
  "full_refresh_overwrite_deduped",
  "full_refresh_append",
  "full_refresh_update",
  "full_refresh_soft_delete",
  "incremental_append",
  "incremental_deduped_history",
  "incremental_update",
  "incremental_soft_delete",
]);
const source = z.object({
  sourceId: z.string(),
  name: z.string(),
  sourceType: z.string(),
  workspaceId: z.string(),
  definitionId: z.string().optional(),
  createdAt: integer.optional(),
});
const destination = z.object({
  destinationId: z.string(),
  name: z.string(),
  destinationType: z.string(),
  workspaceId: z.string(),
  definitionId: z.string().optional(),
  createdAt: integer.optional(),
});
const workspace = z.object({
  workspaceId: z.string(),
  name: z.string(),
  dataResidency: z.string().optional(),
});
const stream = z.object({
  name: z.string(),
  namespace: z.string().optional(),
  syncMode: syncMode.optional(),
  cursorField: z.array(z.string()).optional(),
  primaryKey: z.array(z.array(z.string())).optional(),
  includeFiles: z.boolean().optional(),
  destinationObjectName: z.string().optional(),
  selectedFields: z.array(z.object({ fieldPath: z.array(z.string()).optional() })).optional(),
});
const connection = z.object({
  connectionId: z.string(),
  name: z.string(),
  sourceId: z.string(),
  destinationId: z.string(),
  workspaceId: z.string(),
  status: z.enum(["active", "inactive", "deprecated", "locked"]),
  schedule: z
    .object({
      scheduleType: z.string(),
      cronExpression: z.string().optional(),
      basicTiming: z.string().optional(),
    })
    .optional(),
  nonBreakingSchemaUpdatesBehavior: z.string().optional(),
  notifySchemaChanges: z.boolean().optional(),
  namespaceDefinition: z.string().optional(),
  namespaceFormat: z.string().optional(),
  prefix: z.string().optional(),
  configurations: z.object({ streams: z.array(stream) }).optional(),
  createdAt: integer.optional(),
  tags: z
    .array(z.object({ tagId: z.string(), name: z.string(), color: z.string().optional() }))
    .optional(),
});
const job = z.object({
  jobId: integer,
  status: jobStatus,
  jobType,
  startTime: z.string(),
  connectionId: z.string(),
  lastUpdatedAt: z.string().optional(),
  duration: z.string().optional(),
  bytesSynced: integer.optional(),
  rowsSynced: integer.optional(),
});
const streams = z.array(
  z.object({
    streamName: z.string().optional(),
    streamnamespace: z.string().optional(),
    syncModes: z.array(syncMode).optional(),
    defaultCursorField: z.array(z.string()).optional(),
    sourceDefinedCursorField: z.boolean().optional(),
    sourceDefinedPrimaryKey: z.array(z.array(z.string())).optional(),
    propertyFields: z.array(z.array(z.string())).optional(),
  }),
);
const list = (item: z.ZodType) => z.object({ data: z.array(item) });
const timestamp = z.iso.datetime({ offset: true }).optional();
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  paginated?: boolean;
  query?: Record<string, string>;
};
const descriptors: Descriptor[] = [
  {
    name: "workspaces.list",
    path: "/workspaces",
    input: z.strictObject(inventory),
    output: list(workspace),
    example: {},
    paginated: true,
  },
  {
    name: "workspaces.get",
    path: "/workspaces/{workspaceId}",
    input: z.strictObject({ workspaceId: id }),
    output: workspace,
    example: { workspaceId: "11111111-1111-4111-8111-111111111111" },
  },
  ...(["sources", "destinations"] as const).flatMap((type): Descriptor[] => {
    const key = type === "sources" ? "sourceId" : "destinationId";
    const shape = type === "sources" ? source : destination;
    return [
      {
        name: `${type}.list`,
        path: `/${type}`,
        input: z.strictObject(inventory),
        output: list(shape),
        example: {},
        paginated: true,
      },
      {
        name: `${type}.get`,
        path: `/${type}/{${key}}`,
        input: z.strictObject({ [key]: id }),
        output: shape,
        example: { [key]: "11111111-1111-4111-8111-111111111111" },
        query: { includeSecretCoordinates: "false" },
      },
    ];
  }),
  {
    name: "connections.list",
    path: "/connections",
    input: z.strictObject({ ...inventory, tagIds: z.array(id).min(1).max(100).optional() }),
    output: list(connection),
    example: {},
    paginated: true,
  },
  {
    name: "connections.get",
    path: "/connections/{connectionId}",
    input: z.strictObject({ connectionId: id }),
    output: connection,
    example: { connectionId: "11111111-1111-4111-8111-111111111111" },
  },
  {
    name: "jobs.list",
    path: "/jobs",
    input: z
      .strictObject({
        ...page,
        workspaceIds,
        connectionId: id.optional(),
        jobType: jobType.optional(),
        status: jobStatus.optional(),
        createdAtStart: timestamp,
        createdAtEnd: timestamp,
        updatedAtStart: timestamp,
        updatedAtEnd: timestamp,
        orderBy: z
          .enum(["createdAt|ASC", "createdAt|DESC", "updatedAt|ASC", "updatedAt|DESC"])
          .optional(),
      })
      .refine(
        (v) => !(v.connectionId && v.workspaceIds),
        "Use connectionId or workspaceIds because the provider ignores workspaceIds when both are supplied",
      )
      .refine(
        (v) =>
          (!v.createdAtStart ||
            !v.createdAtEnd ||
            Date.parse(v.createdAtStart) <= Date.parse(v.createdAtEnd)) &&
          (!v.updatedAtStart ||
            !v.updatedAtEnd ||
            Date.parse(v.updatedAtStart) <= Date.parse(v.updatedAtEnd)),
        "Date bounds must be ordered",
      ),
    output: list(job),
    example: {},
    paginated: true,
  },
  {
    name: "jobs.get",
    path: "/jobs/{jobId}",
    input: z.strictObject({
      jobId: z
        .string()
        .regex(/^\d+$/)
        .refine((v) => Number.isSafeInteger(Number(v))),
    }),
    output: job,
    example: { jobId: "123" },
  },
  {
    name: "streams.properties",
    path: "/streams",
    input: z.strictObject({ sourceId: id, destinationId: id.optional() }),
    output: streams,
    example: { sourceId: "11111111-1111-4111-8111-111111111111" },
    query: { ignoreCache: "false" },
  },
];
function operation(d: Descriptor) {
  const pathFields = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return defineOperation({
    name: `airbyte.${d.name}`,
    contractMajor: 1,
    description: `Read Airbyte Cloud ${d.name}; projected pipeline metadata, one bounded JSON result and explicit offset; no sync dispatch or replay.`,
    requirements: { apiHosts: [host], authentication: ["client_credentials"], connection: true },
    options: z.strictObject({}),
    input: d.input,
    output: z.object({ data: d.output, nextOffset: integer.optional() }),
    example: d.example,
    errors: [
      "airbyte-http-error",
      "airbyte-rate-limited",
      "airbyte-invalid-response",
      "airbyte-response-too-large",
    ],
    async run({ input: supplied, upstream }) {
      const input = supplied as Record<string, unknown>;
      const path = d.path.replace(/\{([^}]+)\}/g, (_, k: string) =>
        encodeURIComponent(String(input[k])),
      );
      const query = new URLSearchParams(d.query);
      for (const [key, value] of Object.entries(input))
        if (value !== undefined && !pathFields.includes(key))
          if (Array.isArray(value)) {
            for (const entry of value) query.append(key, String(entry));
          } else query.set(key, String(value));
      const response = await upstream.request({
        host,
        method: "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "Airbyte");
      const parsed = d.output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "airbyte-invalid-response",
          "Airbyte returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      let nextOffset: number | undefined;
      if (
        d.paginated &&
        raw &&
        typeof raw === "object" &&
        "next" in raw &&
        raw.next != null &&
        raw.next !== ""
      ) {
        try {
          if (typeof raw.next !== "string") throw new Error();
          const next = new URL(raw.next);
          const offset = next.searchParams.getAll("offset");
          if (
            next.origin !== "https://api.airbyte.com" ||
            next.pathname !== `/v1${path}` ||
            next.username ||
            next.password ||
            next.hash ||
            offset.length !== 1 ||
            !/^\d+$/.test(offset[0] ?? "")
          )
            throw new Error();
          const value = Number(offset[0]);
          if (
            !Number.isSafeInteger(value) ||
            value > 2147483647 ||
            value <= Number(input.offset ?? 0)
          )
            throw new Error();
          nextOffset = value;
        } catch {
          throw new ServiceError(
            502,
            "airbyte-invalid-response",
            "Airbyte returned an invalid pagination offset",
            { upstream: "may-have-been-sent" },
          );
        }
      }
      return { data: parsed.data, ...(nextOffset !== undefined ? { nextOffset } : {}) };
    },
  });
}
export const airbyteProvider: ProviderPackage = {
  id: "airbyte",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
