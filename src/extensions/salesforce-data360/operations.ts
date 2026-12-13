import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const origin = z.url({ abort: true }).refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.origin === value &&
    !url.port &&
    !url.username &&
    !url.password &&
    /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*\.c360a\.salesforce\.com$/.test(url.hostname)
  );
}, "Use the operator-verified exact Data 360 HTTPS tenant origin");
const base = z.strictObject({ apiOrigin: origin });
const entityType = z.enum(["DataLakeObject", "DataModelObject", "CalculatedInsight"]);
const category = z.enum(["Profile", "Engagement", "Related", "Segment_Membership"]);
const entity = z.object({
  entityName: z.string(),
  displayName: z.string().optional(),
  entityType: z.string().optional(),
  entityCategory: z.string().optional(),
});
const metadata = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  category: z.string().optional(),
  fields: z
    .array(
      z.object({
        name: z.string(),
        displayName: z.string().optional(),
        type: z.string(),
        keyQualifier: z.string().optional(),
      }),
    )
    .max(1000),
});
const nativeId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_:-]+$/);
const scalar = z.union([
  z.string(),
  z.number().refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
  z.null(),
]);
const fieldMetadata = z.object({
  type: z.string(),
  placeInOrder: z.int().nonnegative(),
  typeCode: z.int(),
});
const requirements = {
  authentication: ["static", "jwt_bearer"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "data360-http-error",
  "data360-rate-limited",
  "data360-invalid-response",
  "data360-response-too-large",
];
function invalid(confirmed?: { kind: string; id: string }) {
  return new ServiceError(
    502,
    "data360-invalid-response",
    "Data 360 returned invalid, oversized or incomplete reporting metadata; no query was replayed",
    { upstream: "may-have-been-sent", ...(confirmed ? { confirmedResource: confirmed } : {}) },
  );
}
async function read(context: ProviderContext, apiOrigin: string, path: string, body?: unknown) {
  return readProviderJson(
    await context.upstream.request({
      host: apiOrigin,
      path,
      method: body === undefined ? "GET" : "POST",
      headers: [
        ["accept", "application/json"],
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    "Data360",
  );
}
export const salesforceData360Provider: ProviderPackage = {
  id: "salesforce-data360",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "salesforce-data360.entities.list",
      contractMajor: 1,
      description:
        "Read the bounded native Data 360 entity catalog; no profile values or query execution",
      requirements,
      options: base,
      input: z.strictObject({
        entityType: entityType.optional(),
        entityCategory: category.optional(),
      }),
      output: z.object({ entities: z.array(entity).max(5000), done: z.literal(true) }),
      example: { entityType: "DataModelObject" },
      errors,
      async run(context) {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(context.input))
          if (value !== undefined) query.set(key, value);
        const parsed = z
          .object({ entities: z.array(entity).max(5000), done: z.literal(true) })
          .safeParse(
            await read(
              context,
              context.options.apiOrigin,
              `/api/v1/metadataEntities${query.size ? `?${query}` : ""}`,
            ),
          );
        if (!parsed.success) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "salesforce-data360.entity.get",
      contractMajor: 1,
      description: "Read native field/type/key-qualifier metadata for one operator-fixed entity",
      requirements,
      options: base.extend({ entityName: identifier }),
      input: z.strictObject({}),
      output: z.object({ metadata: z.array(metadata).max(1), found: z.boolean() }),
      example: {},
      errors,
      async run(context) {
        const query = new URLSearchParams({ entityName: context.options.entityName });
        const parsed = z
          .object({ metadata: z.array(metadata).max(1) })
          .safeParse(await read(context, context.options.apiOrigin, `/api/v1/metadata/?${query}`));
        if (
          !parsed.success ||
          parsed.data.metadata.some((value) => value.name !== context.options.entityName)
        )
          throw invalid();
        return { ...parsed.data, found: parsed.data.metadata.length > 0 };
      },
    }),
    defineOperation({
      name: "salesforce-data360.query.run-report",
      contractMajor: 1,
      description:
        "Execute one generated SELECT/LIMIT for an operator-fixed entity and columns; return bounded first-batch results only, no arbitrary SQL or cursor input",
      requirements,
      options: base.extend({
        entityName: identifier,
        columns: z
          .array(identifier)
          .min(1)
          .max(50)
          .refine((values) => new Set(values).size === values.length),
        maxRows: z.int().min(1).max(5000).default(1000),
      }),
      input: z.strictObject({}),
      output: z.object({
        queryId: nativeId,
        rowCount: z.int().nonnegative(),
        data: z.array(z.record(z.string(), scalar)).max(5000),
        metadata: z.record(z.string(), fieldMetadata),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        done: z.boolean(),
        partial: z.boolean(),
        nextBatchId: z.string().nullable(),
        continuationSupported: z.literal(false),
      }),
      example: {},
      errors,
      async run(context) {
        const options = context.options;
        // Identifier grammar excludes quotes, whitespace, SQL operators, paths and comments.
        const sql = `SELECT ${options.columns.map((name) => `"${name}"`).join(", ")} FROM "${options.entityName}" LIMIT ${options.maxRows}`;
        const raw = await read(context, options.apiOrigin, "/api/v2/query", { sql });
        const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const queryId = nativeId.safeParse(record.queryId),
          batchId = nativeId.safeParse(record.nextBatchId);
        const confirmed = queryId.success
          ? { kind: "data360-query", id: queryId.data }
          : batchId.success
            ? { kind: "data360-query-batch", id: batchId.data }
            : undefined;
        const parsed = z
          .object({
            queryId: nativeId,
            rowCount: z.int().nonnegative(),
            data: z.array(z.record(z.string(), z.unknown())).max(options.maxRows),
            metadata: z.record(z.string(), fieldMetadata),
            startTime: z.string().optional(),
            endTime: z.string().optional(),
            done: z.boolean(),
            nextBatchId: z.string().nullable().optional(),
          })
          .safeParse(raw);
        if (
          !parsed.success ||
          parsed.data.rowCount !== parsed.data.data.length ||
          (!parsed.data.done && !batchId.success)
        )
          throw invalid(confirmed);
        const columns = options.columns;
        const outputMetadata: Record<string, z.output<typeof fieldMetadata>> = Object.create(null);
        for (const name of columns) {
          const field = parsed.data.metadata[name];
          if (!field) throw invalid(confirmed);
          outputMetadata[name] = field;
        }
        const data = parsed.data.data.map((row) =>
          Object.fromEntries(
            columns.map((name) => {
              if (!Object.hasOwn(row, name)) throw invalid(confirmed);
              const value = scalar.safeParse(row[name]);
              if (!value.success) throw invalid(confirmed);
              return [name, value.data];
            }),
          ),
        );
        return {
          queryId: parsed.data.queryId,
          rowCount: parsed.data.rowCount,
          data,
          metadata: outputMetadata,
          ...(parsed.data.startTime ? { startTime: parsed.data.startTime } : {}),
          ...(parsed.data.endTime ? { endTime: parsed.data.endTime } : {}),
          done: parsed.data.done,
          partial: !parsed.data.done,
          nextBatchId: parsed.data.nextBatchId ?? null,
          continuationSupported: false as const,
        };
      },
    }),
  ],
};
