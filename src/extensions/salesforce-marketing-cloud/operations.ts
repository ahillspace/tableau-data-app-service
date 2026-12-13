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
const origin = z.url({ abort: true }).refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.origin === value &&
    !url.port &&
    !url.username &&
    !url.password &&
    /^[a-z0-9][a-z0-9-]*\.rest\.marketingcloudapis\.com$/.test(url.hostname)
  );
}, "Use the exact REST origin from the Installed Package");
const base = z.strictObject({ restOrigin: origin });
const key = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_. -]*$/)
  .refine((value) => value !== "." && value !== "..");
const selected = base.extend({ customerKey: key, dataExtensionId: z.uuid() });
const count = z.int().nonnegative();
const metadata = z.object({
  id: z.uuid(),
  key: z.string(),
  name: z.string(),
  description: z.string().optional(),
  isActive: z.boolean().optional(),
  isSendable: z.boolean().optional(),
  isTestable: z.boolean().optional(),
  categoryId: count.optional(),
  rowCount: count.optional(),
  fieldCount: count.optional(),
  createdDate: z.string().optional(),
  modifiedDate: z.string().optional(),
});
const field = z.object({
  id: z.string().optional(),
  name: z.string(),
  type: z.string(),
  ordinal: count.optional(),
  length: count.optional(),
  precision: count.optional(),
  scale: count.optional(),
  isNullable: z.boolean().optional(),
  isPrimaryKey: z.boolean().optional(),
  isHidden: z.boolean().optional(),
  isReadOnly: z.boolean().optional(),
  maskType: z.string().optional(),
  storageType: z.string().optional(),
});
const fieldName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_ ]*$/);
const scalar = z.union([
  z.string(),
  z.number().refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
  z.null(),
]);
const requirements = {
  authentication: ["client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "sfmc-http-error",
  "sfmc-rate-limited",
  "sfmc-invalid-response",
  "sfmc-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "sfmc-invalid-response",
    "Marketing Cloud returned unexpected or mismatched report data",
    { upstream: "may-have-been-sent" },
  );
}
async function read(context: ProviderContext, restOrigin: string, path: string) {
  return readProviderJson(
    await context.upstream.request({
      host: restOrigin,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
    "SFMC",
  );
}
async function details(context: ProviderContext, options: z.output<typeof selected>) {
  const parsed = metadata.safeParse(
    await read(context, options.restOrigin, `/data/v1/customobjects/${options.dataExtensionId}`),
  );
  if (
    !parsed.success ||
    parsed.data.id !== options.dataExtensionId ||
    parsed.data.key !== options.customerKey
  )
    throw invalid();
  return parsed.data;
}
export const salesforceMarketingCloudProvider: ProviderPackage = {
  id: "salesforce-marketing-cloud",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "salesforce-marketing-cloud.data-extensions.search",
      contractMajor: 1,
      description:
        "Search one bounded metadata page of data extensions in the credential's fixed Marketing Cloud business unit",
      requirements,
      options: base,
      input: z.strictObject({
        search: z.string().min(1).max(128),
        page: pageRange.default(1),
        pageSize: z.int().min(1).max(500).default(100),
      }),
      output: z.object({
        items: z.array(metadata).max(500),
        count,
        page: count,
        pageSize: count,
        nextPage: count.nullable(),
        limitReached: z.boolean(),
      }),
      example: { search: "Report", pageSize: 100 },
      errors,
      async run(context) {
        const query = new URLSearchParams({
          $search: context.input.search,
          $page: String(context.input.page),
          $pagesize: String(context.input.pageSize),
        });
        const parsed = z
          .object({
            items: z.array(metadata).max(context.input.pageSize),
            count,
            page: count,
            pageSize: count,
          })
          .safeParse(
            await read(context, context.options.restOrigin, `/data/v1/customobjects?${query}`),
          );
        if (
          !parsed.success ||
          parsed.data.page !== context.input.page ||
          parsed.data.pageSize !== context.input.pageSize
        )
          throw invalid();
        const continuation = numericContinuation(
          context.input.page * context.input.pageSize < parsed.data.count
            ? context.input.page + 1
            : null,
          pageRange,
        );
        return {
          ...parsed.data,
          nextPage: continuation.cursor,
          limitReached: continuation.limitReached,
        };
      },
    }),
    defineOperation({
      name: "salesforce-marketing-cloud.data-extensions.get",
      contractMajor: 1,
      description:
        "Read native data-extension metadata after matching both fixed ID and external customer key",
      requirements,
      options: selected,
      input: z.strictObject({}),
      output: metadata,
      example: {},
      errors,
      run: (context) => details(context, context.options),
    }),
    defineOperation({
      name: "salesforce-marketing-cloud.data-extension-fields.list",
      contractMajor: 1,
      description:
        "Read bounded field metadata for the fixed ID/customer key; validates report identity before field retrieval",
      requirements,
      options: selected,
      input: z.strictObject({}),
      output: z.object({
        id: z.uuid(),
        fields: z.array(field).max(1000),
        fieldCount: count.optional(),
      }),
      example: {},
      errors,
      async run(context) {
        await details(context, context.options);
        const parsed = z
          .object({ id: z.uuid(), fields: z.array(field).max(1000), fieldCount: count.optional() })
          .safeParse(
            await read(
              context,
              context.options.restOrigin,
              `/data/v1/customobjects/${context.options.dataExtensionId}/fields`,
            ),
          );
        if (!parsed.success || parsed.data.id !== context.options.dataExtensionId) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "salesforce-marketing-cloud.data-extension-rows.list",
      contractMajor: 1,
      description:
        "Read one bounded row page from an operator-fixed customerKey and selected fields; no request-token routing or subscriber defaults",
      requirements,
      options: selected.extend({
        fields: z
          .array(fieldName)
          .min(1)
          .max(50)
          .refine((values) => new Set(values).size === values.length),
        pageSize: z.int().min(1).max(500).default(100),
        filter: z.string().min(1).max(2048).optional(),
      }),
      input: z.strictObject({ page: pageRange.default(1) }),
      output: z.object({
        customObjectId: z.uuid(),
        customObjectKey: z.string(),
        page: count,
        pageSize: count,
        count,
        items: z
          .array(
            z.object({
              keys: z.record(z.string(), scalar),
              values: z.record(z.string(), scalar),
              missingFields: z.array(z.string()),
            }),
          )
          .max(500),
        nextPage: count.nullable(),
        limitReached: z.boolean(),
        partial: z.boolean(),
      }),
      example: { page: 1 },
      errors,
      async run(context) {
        const options = context.options,
          input = context.input;
        const query = new URLSearchParams({
          $fields: options.fields.join(","),
          $pagesize: String(options.pageSize),
          $page: String(input.page),
        });
        if (options.filter) query.set("$filter", options.filter);
        const parsed = z
          .object({
            customObjectId: z.uuid(),
            customObjectKey: z.string(),
            page: count,
            pageSize: count,
            count,
            items: z
              .array(
                z.object({
                  keys: z.record(z.string(), z.unknown()),
                  values: z.record(z.string(), z.unknown()),
                }),
              )
              .max(options.pageSize),
          })
          .safeParse(
            await read(
              context,
              options.restOrigin,
              `/data/v1/customobjectdata/key/${encodeURIComponent(options.customerKey)}/rowset?${query}`,
            ),
          );
        if (
          !parsed.success ||
          parsed.data.customObjectId !== options.dataExtensionId ||
          parsed.data.customObjectKey !== options.customerKey ||
          parsed.data.page !== input.page ||
          parsed.data.pageSize !== options.pageSize
        )
          throw invalid();
        const items = parsed.data.items.map((row) => {
          const keys: [string, z.output<typeof scalar>][] = [],
            values: [string, z.output<typeof scalar>][] = [];
          for (const name of options.fields) {
            if (Object.hasOwn(row.keys, name) && Object.hasOwn(row.values, name)) throw invalid();
            for (const [source, target] of [
              [row.keys, keys],
              [row.values, values],
            ] as const)
              if (Object.hasOwn(source, name)) {
                const value = scalar.safeParse(source[name]);
                if (!value.success) throw invalid();
                target.push([name, value.data]);
              }
          }
          return {
            keys: Object.fromEntries(keys),
            values: Object.fromEntries(values),
            missingFields: options.fields.filter(
              (name) => !Object.hasOwn(row.keys, name) && !Object.hasOwn(row.values, name),
            ),
          };
        });
        const continuation = numericContinuation(
          input.page * options.pageSize < parsed.data.count ? input.page + 1 : null,
          pageRange,
        );
        return {
          customObjectId: parsed.data.customObjectId,
          customObjectKey: parsed.data.customObjectKey,
          page: parsed.data.page,
          pageSize: parsed.data.pageSize,
          count: parsed.data.count,
          items,
          nextPage: continuation.cursor,
          limitReached: continuation.limitReached,
          partial: items.some((row) => row.missingFields.length > 0),
        };
      },
    }),
  ],
};
