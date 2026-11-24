import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const googleAdsHost = "https://googleads.googleapis.com/v26";
const id = z.string().regex(/^\d{10}$/);
const options = z.strictObject({ customerId: id.optional(), loginCustomerId: id.optional() });
const page = {
  pageToken: z.string().min(1).max(16384).optional(),
  limit: z.number().int().min(1).max(100000).default(10000),
};
const report = z
  .strictObject({ ...page, startDate: z.iso.date(), endDate: z.iso.date() })
  .refine(
    (v) =>
      v.startDate <= v.endDate && Date.parse(v.endDate) - Date.parse(v.startDate) <= 365 * 86400000,
    "Use at most 366 ordered inclusive days",
  );
const integer = z.string().regex(/^\d+$/);
const customer = z.object({
  resourceName: z.string().optional(),
  id: integer.optional(),
  descriptiveName: z.string().optional(),
  currencyCode: z.string().optional(),
  timeZone: z.string().optional(),
  manager: z.boolean().optional(),
  testAccount: z.boolean().optional(),
});
const entity = z.object({
  resourceName: z.string().optional(),
  id: integer.optional(),
  name: z.string().optional(),
  status: z.string().optional(),
});
const row = z.object({
  customer: customer.optional(),
  customerClient: z
    .object({
      resourceName: z.string().optional(),
      id: integer.optional(),
      clientCustomer: z.string().optional(),
      descriptiveName: z.string().optional(),
      manager: z.boolean().optional(),
      level: integer.optional(),
      currencyCode: z.string().optional(),
      timeZone: z.string().optional(),
      status: z.string().optional(),
    })
    .optional(),
  campaign: entity.optional(),
  adGroup: entity.optional(),
  segments: z.object({ date: z.iso.date().optional() }).optional(),
  metrics: z
    .object({
      impressions: integer.optional(),
      clicks: integer.optional(),
      costMicros: integer.optional(),
      conversions: z.number().optional(),
      conversionsValue: z.number().optional(),
      ctr: z.number().optional(),
    })
    .optional(),
});
const results = z.object({
  results: z.array(row).max(10000).default([]),
  nextPageToken: z.string().optional(),
  totalResultsCount: integer.optional(),
  fieldMask: z.string().optional(),
});
const metrics =
  "segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value, metrics.ctr";
function operation<I extends z.ZodType>(
  name: string,
  input: I,
  query: ((v: z.output<I>) => string) | null,
  example: z.JSONType,
) {
  return defineOperation({
    name: `google-ads.${name}`,
    contractMajor: 1,
    description: query
      ? "Read one fixed-customer Google Ads v26 GAQL reporting page; reuse identical inputs with its opaque page token."
      : "Discover directly accessible customer resource names; manager descendants require a separate customer-client query.",
    requirements: {
      apiHosts: [googleAdsHost],
      authentication: ["authorization_code", "jwt_bearer"],
      connection: true,
    },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      customerId: id.optional(),
      result: query
        ? results
        : z.object({
            resourceNames: z
              .array(z.string().regex(/^customers\/\d{10}$/))
              .max(100000)
              .default([]),
          }),
    }),
    example,
    async run({ upstream, input, options }) {
      if (query && !options.customerId)
        throw new ServiceError(
          400,
          "google-ads-customer-required",
          "Bind a customer ID before reporting",
        );
      const response = await upstream.request({
        host: googleAdsHost,
        path: query
          ? `/customers/${options.customerId}/googleAds:search`
          : "/customers:listAccessibleCustomers",
        method: query ? "POST" : "GET",
        headers: [
          ["accept", "application/json"],
          ...(query
            ? [
                ["content-type", "application/json"] as [string, string],
                ...(options.loginCustomerId
                  ? [["login-customer-id", options.loginCustomerId] as [string, string]]
                  : []),
              ]
            : []),
        ],
        ...(query
          ? {
              body: JSON.stringify({
                query: query(input),
                ...((input as { pageToken?: string }).pageToken
                  ? { pageToken: (input as { pageToken?: string }).pageToken }
                  : {}),
                searchSettings: { returnTotalResultsCount: true },
              }),
            }
          : {}),
      });
      const raw = await readProviderJson(response, "GoogleAds");
      if (raw && typeof raw === "object" && "error" in raw)
        throw new ServiceError(
          502,
          "googleads-query-error",
          "Google Ads returned an error envelope",
          { upstream: "may-have-been-sent" },
        );
      const parsed = (
        query
          ? results
          : z.object({
              resourceNames: z
                .array(z.string().regex(/^customers\/\d{10}$/))
                .max(100000)
                .default([]),
            })
      ).safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "googleads-invalid-response",
          "Google Ads returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        ...(query ? { customerId: options.customerId } : {}),
        result: parsed.data,
      };
    },
  });
}
const range = (v: z.output<typeof report>) =>
  ` WHERE segments.date BETWEEN '${v.startDate}' AND '${v.endDate}' ORDER BY segments.date LIMIT ${v.limit}`;
export const googleAdsProvider: ProviderPackage = {
  id: "google-ads",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("customers.list-accessible", z.strictObject({}), null, {}),
    operation(
      "customers.get",
      z.strictObject({}),
      () =>
        "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.test_account FROM customer LIMIT 1",
      {},
    ),
    operation(
      "manager.clients",
      z.strictObject(page),
      (v) =>
        `SELECT customer_client.id, customer_client.client_customer, customer_client.descriptive_name, customer_client.manager, customer_client.level, customer_client.currency_code, customer_client.time_zone, customer_client.status FROM customer_client LIMIT ${v.limit}`,
      {},
    ),
    ...(["customer", "campaign", "ad_group"] as const).map((resource) =>
      operation(
        `${resource === "customer" ? "customers" : resource === "campaign" ? "campaigns" : "ad-groups"}.report`,
        report,
        (v) =>
          `SELECT customer.id, ${resource === "customer" ? "" : `${resource}.id, ${resource}.name, ${resource}.status, `}${metrics} FROM ${resource}${range(v)}`,
        { startDate: "2026-01-01", endDate: "2026-01-31" },
      ),
    ),
  ],
};
