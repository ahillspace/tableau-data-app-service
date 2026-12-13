import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const instanceOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      /^[a-z0-9][a-z0-9-]*\.service-now\.com$/i.test(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      url.origin === value
    );
  } catch {
    return false;
  }
}, "Use one exact standard HTTPS ServiceNow instance origin");
const table = z.enum([
  "incident",
  "problem",
  "change_request",
  "sc_request",
  "sc_req_item",
  "sc_task",
]);
const field = z.string().regex(/^[a-z][a-z0-9_]*$/);
const writeField = field.refine(
  (value) => !value.startsWith("sys_") && !/(?:password|credential|secret|token)/i.test(value),
  "Only non-system business fields can be written by named operations",
);
const options = z.strictObject({
  instanceOrigin,
  table: table.default("incident"),
  readFields: z
    .array(field)
    .min(1)
    .max(100)
    .default(["sys_id", "number", "short_description", "state", "sys_updated_on"]),
  writeFields: z
    .array(writeField)
    .max(100)
    .default([
      "short_description",
      "description",
      "state",
      "priority",
      "assignment_group",
      "assigned_to",
    ]),
});
const sysId = z.string().regex(/^[0-9a-fA-F]{32}$/);
const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const cell = z.union([
  scalar,
  z.object({ value: scalar.optional(), display_value: scalar.optional() }),
]);
const record = z.record(z.string(), cell);
const selection = {
  fields: z.array(field).min(1).max(100).optional(),
  displayValue: z.enum(["false", "true", "all"]).default("false"),
};
const output = z.object({
  outcome: z.enum(["success", "failed", "unknown"]),
  httpStatus: z.number().int().optional(),
  sys_id: sysId.optional(),
  result: z.union([record, z.array(record)]).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  total: z.number().int().nonnegative().optional(),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  message: z.string(),
});
type Result = z.input<typeof output>;
type Request = {
  method: "GET" | "POST" | "PATCH";
  sys_id?: string | undefined;
  body?: Record<string, z.input<typeof scalar>> | undefined;
  query?: string | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  fields?: string[] | undefined;
  displayValue: "false" | "true" | "all";
};

/** The field/table restrictions are named-operation contracts; upstream ACLs remain authoritative. */
async function run(
  context: ProviderContext,
  config: z.output<typeof options>,
  input: Request,
): Promise<Result> {
  const selected = input.fields ?? config.readFields;
  if (selected.some((name) => !config.readFields.includes(name)))
    throw new ServiceError(
      400,
      "servicenow-field-not-allowed",
      "A requested field is outside the binding's read field list",
      { upstream: "not-sent" },
    );
  if (input.body && Object.keys(input.body).some((name) => !config.writeFields.includes(name)))
    throw new ServiceError(
      400,
      "servicenow-field-not-allowed",
      "A field is outside the binding's write field list",
      { upstream: "not-sent" },
    );
  const fields = [...new Set(["sys_id", ...selected])];
  const query = new URLSearchParams({
    sysparm_fields: fields.join(","),
    sysparm_display_value: input.displayValue,
    sysparm_exclude_reference_link: "true",
  });
  if (input.query !== undefined) query.set("sysparm_query", input.query);
  if (input.offset !== undefined) query.set("sysparm_offset", String(input.offset));
  if (input.limit !== undefined) query.set("sysparm_limit", String(input.limit));
  if (input.body) query.set("sysparm_input_display_value", "false");
  const body = input.body ? JSON.stringify(input.body) : undefined;
  if (body && Buffer.byteLength(body) > 500000)
    throw new ServiceError(
      400,
      "servicenow-request-too-large",
      "Named ServiceNow write exceeds 500000 bytes",
      { upstream: "not-sent" },
    );
  const known = {
    ...(input.sys_id ? { sys_id: input.sys_id } : {}),
    ...(input.offset === undefined ? {} : { offset: input.offset }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  };
  let httpStatus: number | undefined;
  try {
    const response = await context.upstream.request({
      host: `${config.instanceOrigin}/api/now/v2/table/${config.table}`,
      method: input.method,
      path: `${input.sys_id ? `/${input.sys_id}` : ""}?${query}`,
      headers: [
        ["accept", "application/json"],
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
      ],
      ...(body === undefined ? {} : { body }),
    });
    httpStatus = response.status;
    const rawRetry = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const retry = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) : undefined;
    const hints =
      retry !== undefined && Number.isSafeInteger(retry) ? { retryAfterSeconds: retry } : {};
    if (httpStatus < 200 || httpStatus >= 300) {
      response.body.destroy();
      return {
        ...known,
        ...hints,
        httpStatus,
        outcome: "failed",
        message: "ServiceNow returned an unsuccessful HTTP status; no retry was attempted",
      };
    }
    const raw = await readProviderJsonBody(response, "ServiceNow");
    const parsed = z
      .object({
        result: z.union([z.record(z.string(), z.json()), z.array(z.record(z.string(), z.json()))]),
      })
      .safeParse(raw);
    if (!parsed.success)
      return {
        ...known,
        httpStatus,
        outcome: "unknown",
        message: "ServiceNow response could not be verified",
      };
    const native = parsed.data.result;
    const multiple = input.method === "GET" && !input.sys_id;
    if (multiple !== Array.isArray(native))
      return {
        ...known,
        httpStatus,
        outcome: "unknown",
        message: "ServiceNow returned an unexpected record envelope",
      };
    const nativeRecord = !Array.isArray(native) ? native : undefined;
    const rawId = nativeRecord?.sys_id;
    // Display-only scalars are labels, not evidence of the stored record identity.
    const storedId =
      typeof rawId === "object" && rawId !== null && !Array.isArray(rawId)
        ? rawId.value
        : input.displayValue === "true"
          ? undefined
          : rawId;
    const identity = sysId.safeParse(storedId);
    const confirmed = identity.success ? { sys_id: identity.data } : {};
    if (
      input.sys_id &&
      storedId !== undefined &&
      (!identity.success || input.sys_id.toLowerCase() !== identity.data.toLowerCase())
    )
      return {
        ...known,
        httpStatus,
        outcome: "unknown",
        message: "ServiceNow returned an inconsistent record identity",
      };
    const records = z
      .array(record)
      .safeParse(
        (Array.isArray(native) ? native : [native]).map((value) =>
          Object.fromEntries(
            fields.filter((name) => Object.hasOwn(value, name)).map((name) => [name, value[name]]),
          ),
        ),
      );
    if (!records.success)
      return {
        ...known,
        ...confirmed,
        httpStatus,
        outcome: "unknown",
        message: "ServiceNow selected fields could not be verified",
      };
    const rawTotal = response.headers.find(([name]) => name.toLowerCase() === "x-total-count")?.[1];
    const total = rawTotal && /^\d+$/.test(rawTotal) ? Number(rawTotal) : undefined;
    const totalHint = total !== undefined && Number.isSafeInteger(total) ? { total } : {};
    // Do not infer has-more from a short page: the provider applies limits before row ACL filtering.
    return {
      ...known,
      ...confirmed,
      ...totalHint,
      httpStatus,
      outcome: input.method === "POST" && !identity.success ? "unknown" : "success",
      result: multiple ? records.data : records.data[0],
      message:
        input.method === "POST" && !identity.success
          ? "ServiceNow reported creation but returned no readable sys_id"
          : "Selected ACL-visible fields were returned; omitted fields are not synthesized",
    };
  } catch (error) {
    return {
      ...known,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      outcome:
        error instanceof ServiceError && error.upstream === "not-sent" ? "failed" : "unknown",
      message: "ServiceNow request or response failed; remote outcome may be unknown",
    };
  }
}
function operation<I extends z.ZodType>(
  name: string,
  input: I,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `servicenow.records.${name}`,
    contractMajor: 1,
    description,
    requirements: { connection: true },
    options,
    input,
    output,
    example,
    errors: ["servicenow-field-not-allowed", "servicenow-request-too-large"],
    run(context) {
      return run(context, context.options, request(context.input));
    },
  });
}
const exampleId = "00000000000000000000000000000001";
const values = z
  .record(
    writeField,
    scalar.refine(
      (value) =>
        typeof value !== "number" || !Number.isInteger(value) || Number.isSafeInteger(value),
      "Use a string for integers outside the safe numeric range",
    ),
  )
  .refine(
    (value) => Object.keys(value).length > 0 && Object.keys(value).length <= 100,
    "Supply 1-100 permitted fields",
  );
export const servicenowProvider: ProviderPackage = {
  id: "servicenow",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "list",
      z.strictObject({
        ...selection,
        query: z.string().max(16000).optional(),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      (input) => ({ method: "GET", ...input }),
      { limit: 25, query: "active=true^ORDERBYsys_id" },
      "Read one bounded business-table page. Encoded query is provider-validated; invalid terms may be ignored and ACLs can hide rows/fields.",
    ),
    operation(
      "get",
      z.strictObject({ sys_id: sysId, ...selection }),
      (input) => ({ method: "GET", ...input }),
      { sys_id: exampleId },
      "Read selected fields from one exact sys_id in the bound business table; no fuzzy selectors.",
    ),
    operation(
      "insert",
      z.strictObject({ values, ...selection }),
      ({ values, ...input }) => ({ method: "POST", body: values, ...input }),
      { values: { short_description: "Example request" } },
      "Explicitly insert one business record using raw field values. No retries; inspect confirmed sys_id and HTTP 201.",
    ),
    operation(
      "update",
      z.strictObject({ sys_id: sysId, values, ...selection }),
      ({ values, ...input }) => ({ method: "PATCH", body: values, ...input }),
      { sys_id: exampleId, values: { short_description: "Updated description" } },
      "Explicitly patch one exact sys_id with allowed raw field values. No PUT replacement, delete or credential administration.",
    ),
  ],
};
