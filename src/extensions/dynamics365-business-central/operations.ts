import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderBytes } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const id = z.guid();
const base = z.strictObject({
  tenantId: z.uuid(),
  environment: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9_-]+$/),
  readOnlyReplica: z.boolean().default(false),
});
const options = base.extend({ companyId: id });
const decimal = z
  .string()
  .max(128)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
const time = z.string().optional();
const company = z.object({ id, name: z.string(), displayName: z.string().optional() });
const account = z.object({
  id,
  number: z.string(),
  displayName: z.string().optional(),
  category: z.string().optional(),
  subCategory: z.string().optional(),
  blocked: z.boolean().optional(),
  accountType: z.string().optional(),
  directPosting: z.boolean().optional(),
  netChange: decimal.optional(),
  lastModifiedDateTime: time,
});
const ledger = z.object({
  id,
  entryNumber: z.string().regex(/^\d+$/),
  postingDate: z.string(),
  documentNumber: z.string().optional(),
  documentType: z.string().optional(),
  accountId: id,
  accountNumber: z.string(),
  debitAmount: decimal,
  creditAmount: decimal,
  additionalCurrencyDebitAmount: decimal.optional(),
  additionalCurrencyCreditAmount: decimal.optional(),
  lastModifiedDateTime: time,
});
const currency = z.object({
  id,
  code: z.string(),
  displayName: z.string().optional(),
  symbol: z.string().optional(),
  amountDecimalPlaces: z.string().optional(),
  amountRoundingPrecision: decimal.optional(),
  lastModifiedDateTime: time,
});
const item = z.object({
  id,
  number: z.string(),
  displayName: z.string().optional(),
  type: z.string().optional(),
  itemCategoryId: id.optional(),
  itemCategoryCode: z.string().optional(),
  blocked: z.boolean().optional(),
  inventory: decimal.optional(),
  unitPrice: decimal.optional(),
  priceIncludesTax: z.boolean().optional(),
  unitCost: decimal.optional(),
  baseUnitOfMeasureId: id.optional(),
  baseUnitOfMeasureCode: z.string().optional(),
  lastModifiedDateTime: time,
});
const requirements = {
  authentication: ["client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "businesscentral-http-error",
  "businesscentral-rate-limited",
  "businesscentral-invalid-response",
  "businesscentral-response-too-large",
];
const input = z.strictObject({
  pageSize: z.int().min(1).max(500).default(100),
  cursor: z.string().min(1).max(32768).optional(),
});
const dates = { fromDate: z.iso.date(), toDate: z.iso.date() };
const ledgerInput = input
  .extend(dates)
  .refine(
    (value) =>
      value.fromDate <= value.toDate &&
      Date.parse(value.toDate) - Date.parse(value.fromDate) <= 366 * 86400000,
    "Use an ordered reporting interval of at most 366 days",
  );
function apiBase(config: z.output<typeof base>) {
  return `https://api.businesscentral.dynamics.com/v2.0/${config.tenantId}/${config.environment}/api/v2.0`;
}
function invalid() {
  return new ServiceError(
    502,
    "businesscentral-invalid-response",
    "Business Central returned invalid or out-of-bound reporting data",
    { upstream: "may-have-been-sent" },
  );
}
async function read(
  context: ProviderContext,
  config: z.output<typeof base>,
  path: string,
  pageSize?: number,
): Promise<unknown> {
  const response = await context.upstream.request({
    host: apiBase(config),
    path,
    method: "GET",
    headers: [
      ["accept", "application/json"],
      ["OData-MaxVersion", "4.0"],
      ["OData-Version", "4.0"],
      ...(pageSize ? [["prefer", `odata.maxpagesize=${pageSize}`] as [string, string]] : []),
      ...(config.readOnlyReplica ? [["Data-Access-Intent", "ReadOnly"] as [string, string]] : []),
    ],
  });
  const bytes = await readProviderBytes(response, "BusinessCentral");
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      (_key: string, value: unknown, context?: { source?: string }) => {
        if (typeof value !== "number") return value;
        if (typeof context?.source !== "string") throw Error();
        return context.source;
      },
    );
  } catch {
    throw invalid();
  }
}
function nextPath(
  next: string,
  config: z.output<typeof base>,
  path: string,
  parameters: URLSearchParams,
) {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw invalid();
  }
  const expected = new URL(apiBase(config) + path);
  if (
    url.origin !== expected.origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== expected.pathname ||
    [...url.searchParams.keys()].some(
      (key) =>
        ![...parameters.keys(), "$skiptoken", "$skip"].includes(key) ||
        url.searchParams.getAll(key).length !== 1,
    )
  )
    throw invalid();
  for (const [key, value] of parameters) if (url.searchParams.get(key) !== value) throw invalid();
  const skip = url.searchParams.get("$skip"),
    token = url.searchParams.get("$skiptoken");
  if (
    (skip !== null && token !== null) ||
    (!token && skip === null) ||
    (skip !== null && !/^\d+$/.test(skip))
  )
    throw invalid();
  return path + url.search;
}
function list<S extends z.ZodObject>(
  name: string,
  resource: string,
  schema: S,
  ledgerMode = false,
) {
  return defineOperation({
    name: `dynamics365-business-central.${name}.list`,
    contractMajor: 1,
    description:
      "Read one exact company/environment OData finance or inventory page with fixed projections and decimal strings; no contact records or posting",
    requirements,
    options,
    input: ledgerMode ? ledgerInput : input,
    output: z.object({ value: z.array(schema).max(500), next: z.string().nullable() }),
    example: ledgerMode
      ? { fromDate: "2026-01-01", toDate: "2026-12-31", pageSize: 100 }
      : { pageSize: 100 },
    errors,
    async run(context) {
      const path = `/companies(${context.options.companyId})/${resource}`,
        params = new URLSearchParams({
          $select: Object.keys(schema.shape).join(","),
          $orderby: "id asc",
        });
      if (ledgerMode) {
        const range = context.input as z.output<typeof ledgerInput>;
        params.set(
          "$filter",
          `postingDate ge ${range.fromDate} and postingDate le ${range.toDate}`,
        );
      }
      const target = context.input.cursor
        ? nextPath(context.input.cursor, context.options, path, params)
        : `${path}?${params}`;
      const parsed = z
        .object({
          value: z.array(schema).max(context.input.pageSize),
          "@odata.nextLink": z.string().optional(),
        })
        .safeParse(await read(context, context.options, target, context.input.pageSize));
      if (!parsed.success) throw invalid();
      const next = parsed.data["@odata.nextLink"] ?? null;
      if (next) {
        nextPath(next, context.options, path, params);
        if (next === context.input.cursor) throw invalid();
      }
      return { value: parsed.data.value as z.input<S>[], next };
    },
  });
}
export const dynamics365BusinessCentralProvider: ProviderPackage = {
  id: "dynamics365-business-central",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "dynamics365-business-central.companies.list",
      contractMajor: 1,
      description:
        "Discover visible company IDs/names for operator setup within one fixed Entra tenant/environment; no addresses or personnel",
      requirements,
      options: base,
      input,
      output: z.object({ value: z.array(company).max(500), next: z.string().nullable() }),
      example: { pageSize: 100 },
      errors,
      async run(context) {
        const path = "/companies",
          params = new URLSearchParams({ $select: "id,name,displayName", $orderby: "id asc" });
        const target = context.input.cursor
          ? nextPath(context.input.cursor, context.options, path, params)
          : `${path}?${params}`;
        const parsed = z
          .object({
            value: z.array(company).max(context.input.pageSize),
            "@odata.nextLink": z.string().optional(),
          })
          .safeParse(await read(context, context.options, target, context.input.pageSize));
        if (!parsed.success) throw invalid();
        const next = parsed.data["@odata.nextLink"] ?? null;
        if (next) {
          nextPath(next, context.options, path, params);
          if (next === context.input.cursor) throw invalid();
        }
        return { value: parsed.data.value, next };
      },
    }),
    defineOperation({
      name: "dynamics365-business-central.company.get",
      contractMajor: 1,
      description: "Read identity/name for the exact operator-bound reporting company",
      requirements,
      options,
      input: z.strictObject({}),
      output: company,
      example: {},
      errors,
      async run(context) {
        const parsed = company.safeParse(
          await read(
            context,
            context.options,
            `/companies(${context.options.companyId})?$select=id,name,displayName`,
          ),
        );
        if (
          !parsed.success ||
          parsed.data.id.toLowerCase() !== context.options.companyId.toLowerCase()
        )
          throw invalid();
        return parsed.data;
      },
    }),
    list("accounts", "accounts", account),
    list("general-ledger-entries", "generalLedgerEntries", ledger, true),
    list("currencies", "currencies", currency),
    list("items", "items", item),
  ],
};
