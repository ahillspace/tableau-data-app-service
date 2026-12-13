import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const pageRange = z.int().min(1).max(10000);
const company = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const field = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const fields = z
  .array(field)
  .min(1)
  .max(50)
  .refine((values) => new Set(values).size === values.length);
const baseOptions = z.strictObject({ companyDomain: company });
const directoryField = z.enum([
  "id",
  "displayName",
  "firstName",
  "lastName",
  "jobTitle",
  "department",
  "division",
  "location",
  "supervisor",
]);
const directoryOptions = baseOptions.extend({
  fields: z
    .array(directoryField)
    .min(1)
    .max(9)
    .refine((values) => new Set(values).size === values.length, "Directory fields must be unique")
    .default(["id", "jobTitle", "department", "division", "location"]),
  maxRows: z.int().min(1).max(10000).default(1000),
});
const datasetOptions = baseOptions
  .extend({
    datasetName: field,
    fields,
    filter: z.string().min(1).max(4096).optional(),
    orderBy: z
      .array(z.strictObject({ field, direction: z.enum(["asc", "desc"]) }))
      .min(1)
      .max(5)
      .optional(),
  })
  .refine(
    (value) => value.orderBy?.every((order) => value.fields.includes(order.field)) ?? true,
    "Sort fields must be selected",
  );
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const row = z.record(z.string(), scalar);
const count = z.int().nonnegative();
const meta = z.object({
  page: z.int().positive(),
  pageSize: z.int().positive(),
  totalPages: count,
  totalItems: count,
});
function invalid() {
  return new ServiceError(
    502,
    "bamboohr-invalid-response",
    "BambooHR returned invalid or excessive reporting data",
    { upstream: "may-have-been-sent" },
  );
}
async function request(context: ProviderContext, domain: string, path: string, body?: unknown) {
  const response = await context.upstream.request({
    host: `https://${domain}.bamboohr.com/api`,
    path,
    method: body === undefined ? "GET" : "POST",
    headers: [
      ["accept", "application/json"],
      ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
    ],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return readProviderJson(response, "BambooHR");
}
function operation<I extends z.ZodType, O extends z.ZodType, C extends z.ZodType>(
  name: string,
  description: string,
  input: I,
  output: O,
  options: C,
  example: z.JSONType,
  run: (context: ProviderContext, input: z.output<I>, options: z.output<C>) => Promise<z.input<O>>,
) {
  return defineOperation({
    name: `bamboohr.${name}`,
    contractMajor: 1,
    description,
    input,
    output,
    options,
    example,
    requirements: { authentication: ["static"], credentialPlacements: ["basic"], connection: true },
    errors: [
      "bamboohr-http-error",
      "bamboohr-rate-limited",
      "bamboohr-invalid-response",
      "bamboohr-response-too-large",
    ],
    run: (context) => run(context, context.input, context.options),
  });
}
async function directory(context: ProviderContext, options: z.output<typeof directoryOptions>) {
  const raw = z
    .object({
      fields: z.array(
        z.object({ id: z.string(), type: z.string().optional(), name: z.string().optional() }),
      ),
      employees: z.array(z.record(z.string(), z.unknown())).max(options.maxRows),
    })
    .safeParse(await request(context, options.companyDomain, "/v1/employees/directory"));
  if (!raw.success) throw invalid();
  const available = new Set(raw.data.fields.map((field) => field.id));
  const selected = options.fields.filter((field) => field === "id" || available.has(field));
  const employees = raw.data.employees.map((record) => {
    const result: Record<string, z.output<typeof scalar>> = {};
    for (const field of selected)
      if (Object.hasOwn(record, field)) {
        const value = scalar.safeParse(record[field]);
        if (!value.success) throw invalid();
        result[field] = value.data;
      }
    return result;
  });
  return {
    fields: raw.data.fields.filter((field) =>
      selected.includes(field.id as (typeof selected)[number]),
    ),
    employees,
    unavailableFields: options.fields.filter((field) => field !== "id" && !available.has(field)),
    coverage: "published-directory" as const,
  };
}
const directoryOutput = z.object({
  fields: z.array(
    z.object({ id: z.string(), type: z.string().optional(), name: z.string().optional() }),
  ),
  employees: z.array(row),
  unavailableFields: z.array(z.string()),
  coverage: z.literal("published-directory"),
});
export const bamboohrProvider: ProviderPackage = {
  id: "bamboohr",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "directory.get",
      "Read projected fields from the whole published company directory, not an authoritative employee roster",
      z.strictObject({}),
      directoryOutput,
      directoryOptions,
      {},
      (context, _, options) => directory(context, options),
    ),
    operation(
      "directory.summary",
      "Count published directory members by approved organizational fields without returning personnel records",
      z.strictObject({}),
      z.object({
        publishedCount: count,
        coverage: z.literal("published-directory"),
        groups: z.array(z.object({ field: z.string(), value: scalar, count })),
        unavailableFields: z.array(z.string()),
      }),
      directoryOptions,
      {},
      async (context, _, options) => {
        const result = await directory(context, options);
        const groups: { field: string; value: z.output<typeof scalar>; count: number }[] = [];
        for (const field of options.fields.filter(
          (field) =>
            ["department", "division", "location", "jobTitle"].includes(field) &&
            !new Set<string>(result.unavailableFields).has(field),
        )) {
          const counts = new Map<string, { value: z.output<typeof scalar>; count: number }>();
          for (const row of result.employees) {
            const value = row[field] ?? null,
              key = JSON.stringify(value);
            const previous = counts.get(key);
            counts.set(key, { value, count: (previous?.count ?? 0) + 1 });
          }
          for (const value of counts.values()) groups.push({ field, ...value });
        }
        return {
          publishedCount: result.employees.length,
          coverage: result.coverage,
          groups,
          unavailableFields: result.unavailableFields,
        };
      },
    ),
    operation(
      "datasets.list",
      "Discover dataset identifiers and labels only; no employee values",
      z.strictObject({}),
      z.object({ datasets: z.array(z.object({ name: z.string(), label: z.string() })).max(1000) }),
      baseOptions,
      {},
      async (context, _, options) => {
        const parsed = z
          .object({
            datasets: z.array(z.object({ name: z.string(), label: z.string() })).max(1000),
          })
          .safeParse(await request(context, options.companyDomain, "/v1_2/datasets"));
        if (!parsed.success) throw invalid();
        return parsed.data;
      },
    ),
    operation(
      "dataset-fields.list",
      "Read one bounded dataset field-catalog page for operator setup; native endpoint may clamp page numbers",
      z.strictObject({
        page: pageRange.default(1),
        pageSize: z.int().min(1).max(1000).default(100),
      }),
      z.object({
        fields: z
          .array(
            z.object({
              name: z.string(),
              label: z.string(),
              type: z.string().optional(),
              entityName: z.string().optional(),
            }),
          )
          .max(1000),
        requestedPage: count,
        coverage: z.literal("one-page"),
      }),
      baseOptions.extend({ datasetName: field }),
      { page: 1, pageSize: 100 },
      async (context, input, options) => {
        const parsed = z
          .object({
            fields: z
              .array(
                z.object({
                  name: z.string(),
                  label: z.string(),
                  type: z.string().optional(),
                  entityName: z.string().optional(),
                }),
              )
              .max(input.pageSize),
          })
          .safeParse(
            await request(
              context,
              options.companyDomain,
              `/v1_2/datasets/${options.datasetName}/fields?page=${input.page}&page_size=${input.pageSize}`,
            ),
          );
        if (!parsed.success) throw invalid();
        return { ...parsed.data, requestedPage: input.page, coverage: "one-page" as const };
      },
    ),
    operation(
      "dataset-data.list",
      "Read one page of operator-fixed dataset fields and filters with explicit restricted/missing field markers",
      z.strictObject({
        page: pageRange.default(1),
        pageSize: z.int().min(1).max(500).default(100),
      }),
      z.object({
        data: z.array(
          z.object({
            fields: row,
            restrictedFields: z.array(z.string()),
            missingFields: z.array(z.string()),
          }),
        ),
        meta,
        nextPage: count.nullable(),
        limitReached: z.boolean(),
        partial: z.boolean(),
      }),
      datasetOptions,
      { page: 1, pageSize: 100 },
      async (context, input, options) => {
        const body = {
          fields: options.fields,
          page: input.page,
          pageSize: input.pageSize,
          ...(options.filter ? { filter: options.filter } : {}),
          ...(options.orderBy
            ? {
                orderBy: options.orderBy
                  .map((order) => `${order.field} ${order.direction}`)
                  .join(","),
              }
            : {}),
        };
        const parsed = z
          .object({
            data: z
              .array(
                z.object({
                  fields: z.record(z.string(), z.unknown()),
                  _restrictedFields: z.array(z.string()).optional(),
                }),
              )
              .max(input.pageSize),
            meta,
          })
          .safeParse(
            await request(
              context,
              options.companyDomain,
              `/v2/datasets/${options.datasetName}/data`,
              body,
            ),
          );
        if (
          !parsed.success ||
          parsed.data.meta.page !== input.page ||
          parsed.data.meta.pageSize !== input.pageSize ||
          parsed.data.meta.totalPages !== Math.ceil(parsed.data.meta.totalItems / input.pageSize)
        )
          throw invalid();
        const data = parsed.data.data.map((record) => {
          const restrictedRaw = [
            ...(record._restrictedFields ?? []),
            ...(Array.isArray(record.fields._restrictedFields)
              ? record.fields._restrictedFields.filter((v): v is string => typeof v === "string")
              : []),
          ];
          const restrictedSelected = options.fields.filter(
            (field) =>
              restrictedRaw.includes(field) ||
              restrictedRaw.includes(`${options.datasetName}_${field}`),
          );
          const restrictedFields = [...new Set(restrictedRaw)];
          const missingFields = options.fields.filter(
            (field) => !Object.hasOwn(record.fields, field),
          );
          const fields: Record<string, z.output<typeof scalar>> = {};
          for (const field of options.fields)
            if (Object.hasOwn(record.fields, field)) {
              const value = scalar.safeParse(record.fields[field]);
              if (!value.success) throw invalid();
              fields[field] = restrictedSelected.includes(field) ? null : value.data;
            }
          return { fields, restrictedFields, missingFields };
        });
        const continuation = numericContinuation(
          input.page < parsed.data.meta.totalPages ? input.page + 1 : null,
          pageRange,
        );
        return {
          data,
          meta: parsed.data.meta,
          nextPage: continuation.cursor,
          limitReached: continuation.limitReached,
          partial: data.some(
            (row) => row.restrictedFields.length > 0 || row.missingFields.length > 0,
          ),
        };
      },
    ),
  ],
};
