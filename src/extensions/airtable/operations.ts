import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://api.airtable.com/v0";
const baseId = z.string().regex(/^app[A-Za-z0-9]+$/);
const recordId = z.string().regex(/^rec[A-Za-z0-9]+$/);
const table = z
  .string()
  .min(1)
  .refine((value) => value !== "." && value !== "..");
const location = { baseId, tableIdOrName: table };
const fields = z.record(z.string(), z.json());
const record = z.object({ id: z.string(), createdTime: z.string(), fields }).catchall(z.json());
const deleted = z.object({ id: z.string(), deleted: z.literal(true) }).catchall(z.json());
const records = z
  .object({ records: z.array(record), offset: z.string().optional() })
  .catchall(z.json());
const writeOptions = {
  typecast: z.boolean().optional(),
  returnFieldsByFieldId: z.boolean().optional(),
};
const formatting = {
  cellFormat: z.enum(["json", "string"]).optional(),
  timeZone: z.string().min(1).optional(),
  userLocale: z.string().min(1).optional(),
  returnFieldsByFieldId: z.boolean().optional(),
  includeDateDependencyMetadata: z.boolean().optional(),
};
function checkFormatting(
  value: {
    cellFormat?: string | undefined;
    timeZone?: string | undefined;
    userLocale?: string | undefined;
  },
  context: z.RefinementCtx,
) {
  if (value.cellFormat === "string") {
    for (const name of ["timeZone", "userLocale"] as const)
      if (!value[name])
        context.addIssue({
          code: "custom",
          path: [name],
          message: "Required for string cell format",
        });
  }
}
const example = { baseId: "appExample", tableIdOrName: "Tasks" };
const itemExample = { ...example, recordId: "recExample" };
function path(value: { baseId: string; tableIdOrName: string; recordId?: string }) {
  return `/${encodeURIComponent(value.baseId)}/${encodeURIComponent(value.tableIdOrName)}${value.recordId ? `/${encodeURIComponent(value.recordId)}` : ""}`;
}
function query(values: Record<string, unknown>): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) parameters.append(`${key}[]`, String(item));
    else parameters.set(key, String(value));
  }
  return parameters.size ? `?${parameters}` : "";
}
async function request(
  context: ProviderContext,
  route: string,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  body?: unknown,
) {
  const response = await context.upstream.request({
    host,
    path: route,
    method,
    headers: [
      ["accept", "application/json"],
      ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
    ],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 429) {
    response.body.destroy();
    const value = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const seconds = value && /^\d+$/.test(value) ? Number(value) : undefined;
    throw new ServiceError(
      429,
      "airtable-rate-limited",
      "Airtable rate limit reached; the operation was not retried",
      {
        upstream: "may-have-been-sent",
        retryAfterSeconds:
          seconds !== undefined && Number.isSafeInteger(seconds) ? Math.max(30, seconds) : 30,
      },
    );
  }
  return readProviderJson(response, "Airtable");
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  run(context: ProviderContext, value: z.output<I>): Promise<unknown>;
}) {
  return defineOperation({
    name: `airtable.${config.name}`,
    contractMajor: 1,
    description: `${config.description}. One native JSON result up to 8 MiB; no automatic retries.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options: z.strictObject({}),
    input: config.input,
    output: config.output,
    example: config.example,
    errors: [
      "airtable-rate-limited",
      "airtable-http-error",
      "airtable-invalid-response",
      "airtable-response-too-large",
    ],
    async run(context) {
      const value = await config.run(context, context.input);
      if (!config.output.safeParse(value).success)
        throw new ServiceError(
          502,
          "airtable-invalid-response",
          "Airtable returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}

export const airtableProvider: ProviderPackage = {
  id: "airtable",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "bases.list",
      description: "List up to 1000 accessible bases; pass the native offset for the next page",
      input: z.strictObject({ offset: z.string().optional() }),
      output: z
        .object({
          bases: z.array(
            z
              .object({ id: z.string(), name: z.string(), permissionLevel: z.string() })
              .catchall(z.json()),
          ),
          offset: z.string().optional(),
        })
        .catchall(z.json()),
      example: {},
      run: (context, value) => request(context, `/meta/bases${query(value)}`),
    }),
    operation({
      name: "tables.list",
      description: "Get a base's table, field and view schema",
      input: z.strictObject({
        baseId,
        include: z.array(z.literal("visibleFieldIds")).max(1).optional(),
      }),
      output: z
        .object({
          tables: z.array(
            z
              .object({ id: z.string(), name: z.string(), fields: z.array(z.json()) })
              .catchall(z.json()),
          ),
        })
        .catchall(z.json()),
      example: { baseId: "appExample" },
      run: (context, { baseId: id, ...value }) =>
        request(context, `/meta/bases/${encodeURIComponent(id)}/tables${query(value)}`),
    }),
    operation({
      name: "records.list",
      description:
        "Read one page of at most 100 records with explicit formula, fields, sort, view and offset; uses POST listRecords to avoid formula URL-length limits",
      input: z
        .strictObject({
          ...location,
          ...formatting,
          pageSize: z.number().int().min(1).max(100).optional(),
          maxRecords: z.number().int().positive().optional(),
          offset: z.string().optional(),
          view: z.string().optional(),
          filterByFormula: z.string().optional(),
          fields: z.array(z.string()).optional(),
          sort: z
            .array(
              z.strictObject({ field: z.string(), direction: z.enum(["asc", "desc"]).optional() }),
            )
            .optional(),
        })
        .superRefine(checkFormatting),
      output: records,
      example,
      run: (context, { baseId: id, tableIdOrName, ...value }) =>
        request(context, `${path({ baseId: id, tableIdOrName })}/listRecords`, "POST", value),
    }),
    operation({
      name: "records.get",
      description:
        "Get one record; Airtable may search the entire base if the record is absent from the selected table",
      input: z.strictObject({ ...location, recordId, ...formatting }).superRefine(checkFormatting),
      output: record,
      example: itemExample,
      run: (context, { baseId: id, tableIdOrName, recordId: item, ...value }) =>
        request(context, `${path({ baseId: id, tableIdOrName, recordId: item })}${query(value)}`),
    }),
    operation({
      name: "records.create",
      description: "Create one record with explicit fields; typecast is opt-in",
      input: z.strictObject({ ...location, fields, ...writeOptions }),
      output: record,
      example: { ...example, fields: { Name: "New task" } },
      run: (context, { baseId: id, tableIdOrName, ...value }) =>
        request(context, path({ baseId: id, tableIdOrName }), "POST", value),
    }),
    operation({
      name: "records.update",
      description:
        "PATCH one record, preserving unspecified fields; explicit null or empty cell values retain provider meaning",
      input: z.strictObject({ ...location, recordId, fields, ...writeOptions }),
      output: record,
      example: { ...itemExample, fields: { Done: true } },
      run: (context, { baseId: id, tableIdOrName, recordId: item, ...value }) =>
        request(context, path({ baseId: id, tableIdOrName, recordId: item }), "PATCH", value),
    }),
    operation({
      name: "records.delete",
      description: "Delete one explicit record without replay",
      input: z.strictObject({ ...location, recordId }),
      output: deleted,
      example: itemExample,
      run: (context, value) => request(context, path(value), "DELETE"),
    }),
    operation({
      name: "records.create-batch",
      description: "Create 1-10 records in one provider request without splitting or replay",
      input: z.strictObject({
        ...location,
        records: z.array(z.strictObject({ fields })).min(1).max(10),
        ...writeOptions,
      }),
      output: records,
      example: { ...example, records: [{ fields: { Name: "New task" } }] },
      run: (context, { baseId: id, tableIdOrName, ...value }) =>
        request(context, path({ baseId: id, tableIdOrName }), "POST", value),
    }),
    operation({
      name: "records.update-batch",
      description:
        "PATCH 1-10 distinct explicit record IDs in one request, preserving unspecified cells",
      input: z.strictObject({
        ...location,
        records: z
          .array(z.strictObject({ id: recordId, fields }))
          .min(1)
          .max(10)
          .refine((values) => new Set(values.map((item) => item.id)).size === values.length),
        ...writeOptions,
      }),
      output: records,
      example: { ...example, records: [{ id: "recExample", fields: { Done: true } }] },
      run: (context, { baseId: id, tableIdOrName, ...value }) =>
        request(context, path({ baseId: id, tableIdOrName }), "PATCH", value),
    }),
    operation({
      name: "records.delete-batch",
      description: "Delete 1-10 distinct explicit record IDs in one provider request",
      input: z.strictObject({
        ...location,
        records: z
          .array(recordId)
          .min(1)
          .max(10)
          .refine((values) => new Set(values).size === values.length),
      }),
      output: z.object({ records: z.array(deleted) }).catchall(z.json()),
      example: { ...example, records: ["recExample"] },
      run: (context, { baseId: id, tableIdOrName, records: items }) =>
        request(
          context,
          `${path({ baseId: id, tableIdOrName })}${query({ records: items })}`,
          "DELETE",
        ),
    }),
  ],
};
