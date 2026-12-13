import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  accountId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .default("US"),
  marketingMethod: z.enum(["ORGANIC", "ADS"]).default("ORGANIC"),
});
const token = z.string().min(1).max(8192);
const page = z.strictObject({
  pageSize: z.number().int().min(1).max(100).default(50),
  pageToken: token.optional(),
});
const price = z.object({
  amountMicros: z.string().regex(/^-?\d+$/),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
});
const product = z.object({
  name: z.string(),
  base64EncodedName: z.string().optional(),
  offerId: z.string(),
  contentLanguage: z.string(),
  feedLabel: z.string(),
  versionNumber: z.string().optional(),
  archived: z.boolean().optional(),
  productAttributes: z
    .object({
      title: z.string().optional(),
      brand: z.string().optional(),
      availability: z.string().optional(),
      condition: z.string().optional(),
      price: price.optional(),
    })
    .optional(),
  productStatus: z
    .object({
      creationDate: z.string().optional(),
      lastUpdateDate: z.string().optional(),
      googleExpirationDate: z.string().optional(),
      destinationStatuses: z
        .array(
          z.object({
            reportingContext: z.string(),
            approvedCountries: z.array(z.string()).max(300).optional(),
            pendingCountries: z.array(z.string()).max(300).optional(),
            disapprovedCountries: z.array(z.string()).max(300).optional(),
          }),
        )
        .max(50)
        .optional(),
      itemLevelIssues: z
        .array(
          z.object({
            code: z.string(),
            severity: z.string().optional(),
            attribute: z.string().optional(),
            reportingContext: z.string().optional(),
            applicableCountries: z.array(z.string()).max(300).optional(),
            resolution: z.string().optional(),
          }),
        )
        .max(500)
        .optional(),
    })
    .optional(),
});
const performance = z.object({
  date: z.object({
    year: z.number().int().min(2000).max(9999),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
  }),
  marketingMethod: z.string(),
  clicks: z.string().regex(/^\d+$/).optional(),
  impressions: z.string().regex(/^\d+$/).optional(),
  clickThroughRate: z.number().optional(),
});
const requirements = {
  authentication: ["authorization_code", "jwt_bearer"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
function invalid(): never {
  throw new ServiceError(
    502,
    "google-merchant-invalid-response",
    "Merchant API returned unexpected bounded account reporting data",
    { upstream: "may-have-been-sent" },
  );
}
function operation(kind: "products.list" | "products.get" | "performance.daily") {
  const reporting = kind === "performance.daily";
  const host = reporting
    ? "https://merchantapi.googleapis.com/reports/v1/accounts"
    : "https://merchantapi.googleapis.com/products/v1/accounts";
  const input =
    kind === "products.get"
      ? z.strictObject({
          contentLanguage: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
          feedLabel: z.string().regex(/^[A-Z0-9_-]{1,20}$/),
          offerId: z.string().min(1).max(200),
        })
      : kind === "products.list"
        ? page
        : page
            .extend({ from: z.iso.date(), to: z.iso.date() })
            .refine(
              (v) =>
                Date.parse(v.from) <= Date.parse(v.to) &&
                Date.parse(v.to) - Date.parse(v.from) < 31 * 86400000,
              "Use at most 31 inclusive reporting days",
            );
  return defineOperation({
    name: `google-merchant.${kind}`,
    contractMajor: 1,
    description:
      "Read stable Merchant API v1 processed product diagnostics or fixed daily performance for one approved merchant account.",
    requirements: { ...requirements, apiHosts: [host] },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      products: z.array(product).max(100).optional(),
      product: product.optional(),
      results: z
        .array(z.object({ productPerformanceView: performance }))
        .max(100)
        .optional(),
      nextPageToken: token.optional(),
    }),
    example:
      kind === "products.get"
        ? { contentLanguage: "en", feedLabel: "US", offerId: "report-sku" }
        : kind === "performance.daily"
          ? { from: "2026-01-01", to: "2026-01-07" }
          : {},
    async run({ input, options, upstream }) {
      const v = input as {
        contentLanguage?: string;
        feedLabel?: string;
        offerId?: string;
        pageSize?: number;
        pageToken?: string;
        from?: string;
        to?: string;
      };
      const parent = `accounts/${options.accountId}`;
      const q = new URLSearchParams();
      if (v.pageSize) q.set("pageSize", String(v.pageSize));
      if (v.pageToken) q.set("pageToken", v.pageToken);
      const productId =
        kind === "products.get"
          ? Buffer.from(`${v.contentLanguage}~${v.feedLabel}~${v.offerId}`).toString("base64url")
          : undefined;
      const query = reporting
        ? `SELECT date, marketing_method, clicks, impressions, click_through_rate FROM product_performance_view WHERE date BETWEEN '${v.from}' AND '${v.to}' AND marketing_method = '${options.marketingMethod}' AND customer_country_code = '${options.country}' ORDER BY date ASC`
        : undefined;
      const response = await upstream.request({
        host,
        path: reporting
          ? `/${options.accountId}/reports:search`
          : kind === "products.get"
            ? `/${options.accountId}/products/${productId}`
            : `/${options.accountId}/products?${q}`,
        method: reporting ? "POST" : "GET",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json"],
        ],
        ...(reporting
          ? {
              body: JSON.stringify({
                query,
                pageSize: v.pageSize,
                ...(v.pageToken ? { pageToken: v.pageToken } : {}),
              }),
            }
          : {}),
      });
      const raw = await readProviderJson(response, "Google-Merchant");
      if (reporting) {
        const p = z
          .object({
            results: z
              .array(z.object({ productPerformanceView: performance }))
              .max(v.pageSize!)
              .default([]),
            nextPageToken: token.optional(),
          })
          .safeParse(raw);
        if (
          !p.success ||
          (p.data.nextPageToken === v.pageToken && v.pageToken !== undefined) ||
          p.data.results.some((row) => {
            const d = row.productPerformanceView.date,
              iso = `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
            return (
              !z.iso.date().safeParse(iso).success ||
              iso < v.from! ||
              iso > v.to! ||
              row.productPerformanceView.marketingMethod !== options.marketingMethod
            );
          })
        )
          invalid();
        return { httpStatus: response.status, ...p.data };
      }
      const bound = (p: z.infer<typeof product>) =>
        p.name.startsWith(`${parent}/products/`) &&
        (!p.base64EncodedName || p.base64EncodedName.startsWith(`${parent}/products/`));
      if (kind === "products.get") {
        const p = product.safeParse(raw);
        if (
          !p.success ||
          !bound(p.data) ||
          p.data.offerId !== v.offerId ||
          p.data.contentLanguage !== v.contentLanguage ||
          p.data.feedLabel !== v.feedLabel
        )
          invalid();
        return { httpStatus: response.status, product: p.data };
      }
      const p = z
        .object({
          products: z.array(product).max(v.pageSize!).default([]),
          nextPageToken: token.optional(),
        })
        .safeParse(raw);
      if (
        !p.success ||
        p.data.products.some((x) => !bound(x)) ||
        (p.data.nextPageToken === v.pageToken && v.pageToken !== undefined)
      )
        invalid();
      return { httpStatus: response.status, ...p.data };
    },
  });
}
export const googleMerchantProvider: ProviderPackage = {
  id: "google-merchant",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation("products.list"),
    operation("products.get"),
    operation("performance.daily"),
  ],
};
