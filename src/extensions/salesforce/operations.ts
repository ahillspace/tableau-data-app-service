import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";
import { salesforceBulkOperations } from "./bulk.ts";
import { salesforceOptions as options } from "./config.ts";

const empty = z.strictObject({});
const objectName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/);
const recordId = z.string().regex(/^(?:[A-Za-z0-9]{15}|[A-Za-z0-9]{18})$/);
const jsonObject = z.record(z.string(), z.json());
const changes = z
  .record(objectName, z.json())
  .refine((value) => Object.keys(value).length > 0, "At least one field required");
const error = z.strictObject({ code: z.string(), fields: z.array(z.string()) });
const queryLocatorText = z.string().max(4096);
const queryResult = z
  .object({
    totalSize: z.int().nonnegative(),
    done: z.boolean(),
    records: z.array(jsonObject),
    nextRecordsUrl: queryLocatorText.optional(),
  })
  .catchall(z.json());
const knownCodes = new Set([
  "INVALID_SESSION_ID",
  "INVALID_TYPE",
  "INVALID_FIELD",
  "INVALID_QUERY_LOCATOR",
  "MALFORMED_QUERY",
  "INSUFFICIENT_ACCESS",
  "INSUFFICIENT_ACCESS_OR_READONLY",
  "NOT_FOUND",
  "REQUEST_LIMIT_EXCEEDED",
  "REQUIRED_FIELD_MISSING",
  "INVALID_FIELD_FOR_INSERT_UPDATE",
  "INVALID_CROSS_REFERENCE_KEY",
  "FIELD_CUSTOM_VALIDATION_EXCEPTION",
  "DUPLICATES_DETECTED",
  "DUPLICATE_VALUE",
  "ENTITY_IS_DELETED",
  "UNABLE_TO_LOCK_ROW",
  "STRING_TOO_LONG",
  "CANNOT_INSERT_UPDATE_ACTIVATE_ENTITY",
  "INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST",
  "NUMBER_OUTSIDE_VALID_RANGE",
]);
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
const wireErrors = z
  .array(
    z
      .object({
        errorCode: z.string(),
        message: z.string(),
        fields: z.array(z.string()).optional(),
      })
      .catchall(z.json()),
  )
  .min(1);

function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Salesforce returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  method?: string;
  path(input: z.output<I>, version: string): string;
  body?(input: z.output<I>): unknown;
  noContent?: boolean;
  validate?(value: z.output<O>, version: string): boolean;
}) {
  const output = z.strictObject({
    outcome: z.enum(["success", "error"]),
    httpStatus: z.int(),
    data: config.output.nullable(),
    errors: z.array(error),
  });
  return defineOperation({
    name: config.name,
    contractMajor: 1,
    description: config.description,
    requirements: { authentication: ["authorization_code", "static"], connection: true },
    options,
    input: config.input,
    output,
    example: config.example,
    errors,
    async run(context) {
      const body = config.body?.(context.input);
      const response = await context.upstream.request({
        host: context.options.tenantOrigin,
        path: config.path(context.input, context.options.apiVersion),
        method: config.method ?? "GET",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status === 429) await readProviderJson(response);
      if (response.status < 200 || response.status >= 300) {
        const parsed = wireErrors.safeParse(await readProviderJsonBody(response));
        if (!parsed.success) throw invalid();
        return {
          outcome: "error" as const,
          httpStatus: response.status,
          data: null,
          errors: parsed.data.map((item) => ({
            code: knownCodes.has(item.errorCode) ? item.errorCode : "UNKNOWN_ERROR",
            fields: (item.fields ?? []).filter((name) => objectName.safeParse(name).success),
          })),
        };
      }
      const value =
        config.noContent && response.status === 204
          ? (response.body.destroy(),
            { id: (context.input as { recordId: string }).recordId, success: true })
          : await readProviderJson(response);
      const parsed = config.output.safeParse(value);
      if (
        !parsed.success ||
        (config.validate && !config.validate(parsed.data, context.options.apiVersion))
      )
        throw invalid();
      return {
        outcome: "success" as const,
        httpStatus: response.status,
        data: value as z.input<O>,
        errors: [],
      };
    },
  });
}
function queryLocator(value: string | undefined, version: string) {
  const prefix = `${base(version)}/query/`;
  return (
    queryLocatorText.safeParse(value).success &&
    value !== undefined &&
    value.startsWith(prefix) &&
    /^[A-Za-z0-9_-]+$/.test(value.slice(prefix.length))
  );
}
const base = (version: string) => `/services/data/v${version}`;
export const salesforceProvider: ProviderPackage = {
  id: "salesforce",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    ...salesforceBulkOperations,
    operation({
      name: "salesforce.versions.list",
      description: "List API versions published by the configured Salesforce tenant",
      input: empty,
      output: z.array(
        z.object({ label: z.string(), url: z.string(), version: z.string() }).catchall(z.json()),
      ),
      example: {},
      path: () => "/services/data/",
    }),
    operation({
      name: "salesforce.sobjects.list",
      description: "List sObjects visible to the connected Salesforce identity",
      input: empty,
      output: z
        .object({
          sobjects: z.array(z.object({ name: z.string(), label: z.string() }).catchall(z.json())),
        })
        .catchall(z.json()),
      example: {},
      path: (_input, version) => `${base(version)}/sobjects/`,
    }),
    operation({
      name: "salesforce.sobjects.describe",
      description: "Describe an sObject's fields and permissions",
      input: z.strictObject({ sObject: objectName }),
      output: z
        .object({
          name: z.string(),
          fields: z.array(z.object({ name: z.string(), type: z.string() }).catchall(z.json())),
        })
        .catchall(z.json()),
      example: { sObject: "Account" },
      path: (input, version) => `${base(version)}/sobjects/${input.sObject}/describe/`,
    }),
    operation({
      name: "salesforce.query",
      description: "Execute one SOQL query page without following continuation URLs",
      input: z.strictObject({ soql: z.string().min(1).max(100000) }),
      output: queryResult,
      validate: (value, version) =>
        (value.done && value.nextRecordsUrl === undefined) ||
        queryLocator(value.nextRecordsUrl, version),
      example: { soql: "SELECT Id, Name FROM Account LIMIT 25" },
      path: (input, version) => `${base(version)}/query?${new URLSearchParams({ q: input.soql })}`,
    }),
    operation({
      name: "salesforce.query-more",
      description:
        "Read one page from a relative query locator on the same tenant and pinned API version",
      input: z.strictObject({ nextRecordsUrl: queryLocatorText }),
      output: queryResult,
      validate: (value, version) =>
        (value.done && value.nextRecordsUrl === undefined) ||
        queryLocator(value.nextRecordsUrl, version),
      example: { nextRecordsUrl: "/services/data/v68.0/query/01g000000000001AAA-2000" },
      path: (input, version) => {
        if (!queryLocator(input.nextRecordsUrl, version))
          throw new ServiceError(
            400,
            "invalid-input",
            "Expected a relative query locator for the configured Salesforce API version",
            { upstream: "not-sent" },
          );
        return input.nextRecordsUrl;
      },
    }),
    operation({
      name: "salesforce.records.get",
      description: "Retrieve one Salesforce record by exact sObject and record ID",
      input: z.strictObject({
        sObject: objectName,
        recordId,
        fields: z.array(objectName).min(1).max(200).optional(),
      }),
      output: jsonObject,
      example: { sObject: "Account", recordId: "001000000000001AAA", fields: ["Id", "Name"] },
      path: (input, version) =>
        `${base(version)}/sobjects/${input.sObject}/${input.recordId}${input.fields ? `?${new URLSearchParams({ fields: input.fields.join(",") })}` : ""}`,
    }),
    operation({
      name: "salesforce.records.create",
      description: "Create one Salesforce record and retain its confirmed ID",
      method: "POST",
      input: z.strictObject({ sObject: objectName, fields: changes }),
      output: z
        .object({ id: z.string(), success: z.literal(true), errors: z.array(z.json()).length(0) })
        .catchall(z.json()),
      example: { sObject: "Account", fields: { Name: "Report review" } },
      path: (input, version) => `${base(version)}/sobjects/${input.sObject}/`,
      body: (input) => input.fields,
    }),
    operation({
      name: "salesforce.records.update",
      description:
        "Update one Salesforce record; confirmed HTTP 204 retains the requested record ID",
      method: "PATCH",
      input: z.strictObject({ sObject: objectName, recordId, fields: changes }),
      output: z.strictObject({ id: z.string(), success: z.literal(true) }),
      example: {
        sObject: "Account",
        recordId: "001000000000001AAA",
        fields: { Name: "Report reviewed" },
      },
      path: (input, version) => `${base(version)}/sobjects/${input.sObject}/${input.recordId}`,
      body: (input) => input.fields,
      noContent: true,
    }),
    operation({
      name: "salesforce.records.delete",
      description: "Delete one exact Salesforce record; confirmed HTTP 204 retains its ID",
      method: "DELETE",
      input: z.strictObject({ sObject: objectName, recordId }),
      output: z.strictObject({ id: z.string(), success: z.literal(true) }),
      example: { sObject: "Account", recordId: "001000000000001AAA" },
      path: (input, version) => `${base(version)}/sobjects/${input.sObject}/${input.recordId}`,
      noContent: true,
    }),
  ],
};
