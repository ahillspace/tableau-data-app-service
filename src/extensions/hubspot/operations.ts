import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

export const hubspotApiVersion = "2026-09";
const host = "https://api.hubapi.com";
const objectType = z.enum(["contacts", "companies", "deals", "tickets"]);
const objectId = z.string().regex(/^\d+$/);
const propertyName = z.string().regex(/^[A-Za-z0-9_]+$/);
const propertyValues = z
  .record(propertyName, z.string())
  .refine((value) => Object.keys(value).length > 0);
const filter = z.discriminatedUnion("operator", [
  z.strictObject({
    propertyName,
    operator: z.enum([
      "EQ",
      "NEQ",
      "LT",
      "LTE",
      "GT",
      "GTE",
      "CONTAINS_TOKEN",
      "NOT_CONTAINS_TOKEN",
    ]),
    value: z.string(),
  }),
  z.strictObject({
    propertyName,
    operator: z.literal("BETWEEN"),
    value: z.string(),
    highValue: z.string(),
  }),
  z.strictObject({
    propertyName,
    operator: z.enum(["IN", "NOT_IN"]),
    values: z.array(z.string()).min(1),
  }),
  z.strictObject({ propertyName, operator: z.enum(["HAS_PROPERTY", "NOT_HAS_PROPERTY"]) }),
]);
const search = z
  .strictObject({
    objectType,
    after: z
      .string()
      .regex(/^\d+$/)
      .refine((value) => Number(value) < 10000)
      .default("0"),
    limit: z.number().int().min(1).max(200).default(10),
    query: z.string().max(3000).optional(),
    properties: z.array(propertyName).default([]),
    sorts: z
      .array(
        z.union([
          z.string().min(1),
          z.strictObject({ propertyName, direction: z.enum(["ASCENDING", "DESCENDING"]) }),
        ]),
      )
      .max(1)
      .default([]),
    filterGroups: z
      .array(z.strictObject({ filters: z.array(filter).min(1).max(6) }))
      .max(5)
      .refine((groups) => groups.reduce((count, group) => count + group.filters.length, 0) <= 18)
      .default([]),
  })
  .superRefine(({ objectType: _, ...body }, context) => {
    if (JSON.stringify(body).length > 3000)
      context.addIssue({
        code: "custom",
        message: "HubSpot search request exceeds 3000 characters",
      });
  });
const record = z
  .object({ id: z.string(), properties: z.record(z.string(), z.json()) })
  .catchall(z.json());
const page = z.object({ results: z.array(record), paging: z.json().optional() }).catchall(z.json());
const readFields = {
  properties: z.array(propertyName).optional(),
  propertiesWithHistory: z.array(propertyName).optional(),
  associations: z.array(objectType).optional(),
  archived: z.boolean().optional(),
};
const example = { objectType: "contacts" };
const itemExample = { ...example, objectId: "123" };
function query(values: Record<string, unknown>) {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    if (value !== undefined)
      parameters.set(key, Array.isArray(value) ? value.join(",") : String(value));
  return parameters.size ? `?${parameters}` : "";
}
function objectPath(type: string, id?: string) {
  return `/crm/objects/${hubspotApiVersion}/${type}${id ? `/${encodeURIComponent(id)}` : ""}`;
}
async function request(
  context: ProviderContext,
  path: string,
  method: "GET" | "POST" | "PATCH" = "GET",
  body?: unknown,
) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method,
      headers: [
        ["accept", "application/json"],
        ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    "HubSpot",
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  run(context: ProviderContext, input: z.output<I>): Promise<unknown>;
}) {
  return defineOperation({
    name: `hubspot.${config.name}`,
    contractMajor: 1,
    description: `${config.description}. HubSpot ${hubspotApiVersion}; one native JSON response up to 8 MiB, no automatic pagination or retries.`,
    requirements: {
      apiHosts: [host],
      authentication: ["static", "authorization_code"],
      connection: true,
    },
    options: z.strictObject({}),
    input: config.input,
    output: config.output,
    example: config.example,
    errors: [
      "hubspot-rate-limited",
      "hubspot-http-error",
      "hubspot-invalid-response",
      "hubspot-response-too-large",
    ],
    async run(context) {
      const value = await config.run(context, context.input);
      if (!config.output.safeParse(value).success)
        throw new ServiceError(
          502,
          "hubspot-invalid-response",
          "HubSpot returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}

export const hubspotProvider: ProviderPackage = {
  id: "hubspot",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation({
      name: "objects.list",
      description:
        "List contacts, companies, deals or tickets with explicit selected fields and opaque after cursor",
      input: z.strictObject({
        objectType,
        ...readFields,
        limit: z.number().int().min(1).max(100).optional(),
        after: z.string().optional(),
      }),
      output: page,
      example,
      run: (context, { objectType: type, ...value }) =>
        request(context, `${objectPath(type)}${query(value)}`),
    }),
    operation({
      name: "objects.get",
      description: "Get one CRM record by its internal numeric ID",
      input: z.strictObject({ objectType, objectId, ...readFields }),
      output: record,
      example: itemExample,
      run: (context, { objectType: type, objectId: id, ...value }) =>
        request(context, `${objectPath(type, id)}${query(value)}`),
    }),
    operation({
      name: "objects.search",
      description:
        "Search a CRM object with typed filter operators; at most 200 per page, five groups, six filters per group, 18 filters total, one sort, 3000-character body and 10000 results per query",
      input: search,
      output: page.extend({ total: z.number().int().nonnegative() }),
      example,
      run: (context, { objectType: type, ...value }) =>
        request(context, `${objectPath(type)}/search`, "POST", value),
    }),
    operation({
      name: "objects.create",
      description:
        "Create one selected CRM object with explicit string-valued properties; provider enforces required object-specific fields and permissions",
      input: z.strictObject({ objectType, properties: propertyValues }),
      output: record,
      example: { ...example, properties: { email: "viewer@example.invalid", firstname: "Viewer" } },
      run: (context, { objectType: type, ...value }) =>
        request(context, objectPath(type), "POST", value),
    }),
    operation({
      name: "objects.update",
      description:
        "PATCH one explicit CRM object ID; omitted properties stay unchanged and an empty string clears a property when supported",
      input: z.strictObject({ objectType, objectId, properties: propertyValues }),
      output: record,
      example: { ...itemExample, properties: { firstname: "Updated" } },
      run: (context, { objectType: type, objectId: id, ...value }) =>
        request(context, objectPath(type, id), "PATCH", value),
    }),
    operation({
      name: "properties.list",
      description: "Read property metadata, including property types and enumeration options",
      input: z.strictObject({ objectType, archived: z.boolean().optional() }),
      output: z
        .object({
          results: z.array(
            z.object({ name: z.string(), label: z.string(), type: z.string() }).catchall(z.json()),
          ),
        })
        .catchall(z.json()),
      example,
      run: (context, { objectType: type, ...value }) =>
        request(context, `/crm/properties/${hubspotApiVersion}/${type}${query(value)}`),
    }),
    operation({
      name: "properties.get",
      description: "Read one property's metadata by its internal name",
      input: z.strictObject({ objectType, propertyName, archived: z.boolean().optional() }),
      output: z
        .object({ name: z.string(), label: z.string(), type: z.string() })
        .catchall(z.json()),
      example: { ...example, propertyName: "email" },
      run: (context, { objectType: type, propertyName: name, ...value }) =>
        request(
          context,
          `/crm/properties/${hubspotApiVersion}/${type}/${encodeURIComponent(name)}${query(value)}`,
        ),
    }),
    operation({
      name: "associations.read-batch",
      description:
        "Read associations for 1-100 distinct source IDs in one bounded batch; preserve native status/results/errors and each source's paging after cursor",
      input: z.strictObject({
        fromObjectType: objectType,
        toObjectType: objectType,
        inputs: z
          .array(z.strictObject({ id: objectId, after: z.string().optional() }))
          .min(1)
          .max(100)
          .refine((values) => new Set(values.map((value) => value.id)).size === values.length),
      }),
      output: z
        .object({
          status: z.enum(["PENDING", "PROCESSING", "CANCELED", "COMPLETE"]),
          results: z.array(z.json()).optional(),
          errors: z.array(z.json()).optional(),
        })
        .catchall(z.json()),
      example: { fromObjectType: "contacts", toObjectType: "companies", inputs: [{ id: "123" }] },
      run: (context, { fromObjectType, toObjectType, inputs }) =>
        request(
          context,
          `/crm/associations/${hubspotApiVersion}/${fromObjectType}/${toObjectType}/batch/read`,
          "POST",
          { inputs },
        ),
    }),
  ],
};
