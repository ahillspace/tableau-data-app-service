import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const sku = z.string().min(1).max(50);
const options = z.strictObject({
  sellerId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  marketplace: z.literal("EBAY_US").default("EBAY_US"),
});
const number = z.number().int().nonnegative();
const item = z.object({
  sku,
  locale: z.string().optional(),
  condition: z.string().optional(),
  product: z
    .object({
      title: z.string().optional(),
      brand: z.string().optional(),
      mpn: z.string().optional(),
      epid: z.string().optional(),
    })
    .optional(),
  availability: z
    .object({ shipToLocationAvailability: z.object({ quantity: number.optional() }).optional() })
    .optional(),
});
const metrics = ["TOTAL_IMPRESSION_TOTAL", "LISTING_VIEWS_TOTAL", "TRANSACTION"] as const;
const value = z.object({
  applicable: z.boolean(),
  value: z.union([z.string(), z.number(), z.null()]).optional(),
});
const warning = z.object({
  errorId: z.number().int().optional(),
  domain: z.string().optional(),
  category: z.string().optional(),
});
const report = z.object({
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  lastUpdatedDate: z.string().optional(),
  header: z.object({
    dimensionKeys: z
      .array(z.object({ key: z.literal("DAY"), dataType: z.string().optional() }))
      .length(1),
    metrics: z.array(z.object({ key: z.enum(metrics), dataType: z.string().optional() })).length(3),
  }),
  records: z
    .array(
      z.object({
        dimensionValues: z.array(value).length(1),
        metricValues: z.array(value).length(3),
      }),
    )
    .max(31)
    .default([]),
  warnings: z.array(warning).max(100).optional(),
});
function invalid(): never {
  throw new ServiceError(
    502,
    "ebay-sell-invalid-response",
    "eBay returned unexpected bounded seller reporting metadata",
    { upstream: "may-have-been-sent" },
  );
}
const requirements = {
  authentication: ["static", "authorization_code"] as const,
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
function operation(kind: "inventory.list" | "inventory.get" | "traffic.daily") {
  const input =
    kind === "inventory.get"
      ? z.strictObject({ sku })
      : kind === "inventory.list"
        ? z.strictObject({
            limit: z.number().int().min(1).max(100).default(50),
            offset: z.number().int().min(0).max(100000).default(0),
          })
        : z
            .strictObject({ from: z.iso.date(), to: z.iso.date() })
            .refine(
              (v) =>
                Date.parse(v.from) <= Date.parse(v.to) &&
                Date.parse(v.to) - Date.parse(v.from) < 31 * 86400000,
              "Use at most 31 inclusive reporting days",
            );
  return defineOperation({
    name: `ebay-sell.${kind}`,
    contractMajor: 1,
    description:
      "Read inventory metadata or fixed daily US marketplace traffic for the verified consenting seller, without orders or listing changes.",
    requirements,
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      item: item.optional(),
      items: z.array(item).max(100).optional(),
      total: number.optional(),
      size: number.optional(),
      nextOffset: number.nullable().optional(),
      report: report.optional(),
    }),
    example:
      kind === "inventory.get"
        ? { sku: "report-sku" }
        : kind === "traffic.daily"
          ? { from: "2026-01-01", to: "2026-01-07" }
          : {},
    async run({ input, options, upstream }) {
      const identity = z.object({ userId: z.string() }).safeParse(
        await readProviderJson(
          await upstream.request({
            host: "https://apiz.ebay.com/commerce/identity/v1/user",
            path: "/",
            method: "GET",
            headers: [["accept", "application/json"]],
          }),
          "eBay-Sell",
        ),
      );
      if (!identity.success) invalid();
      if (identity.data.userId !== options.sellerId)
        throw new ServiceError(
          403,
          "ebay-sell-owner-mismatch",
          "The saved user credential does not belong to the approved seller",
          { upstream: "may-have-been-sent" },
        );
      const v = input as {
        sku?: string;
        limit?: number;
        offset?: number;
        from?: string;
        to?: string;
      };
      const q = new URLSearchParams();
      if (kind === "traffic.daily") {
        q.set("dimension", "DAY");
        q.set(
          "filter",
          `marketplace_ids:{${options.marketplace}},date_range:[${v.from!.replaceAll("-", "")}..${v.to!.replaceAll("-", "")}]`,
        );
        q.set("metric", metrics.join(","));
      } else if (kind === "inventory.list") {
        q.set("limit", String(v.limit));
        q.set("offset", String(v.offset));
      }
      const host =
        kind === "traffic.daily"
          ? "https://api.ebay.com/sell/analytics/v1/traffic_report"
          : "https://api.ebay.com/sell/inventory/v1/inventory_item";
      const response = await upstream.request({
        host,
        path: kind === "inventory.get" ? `/${encodeURIComponent(v.sku!)}` : `?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "eBay-Sell");
      if (kind === "traffic.daily") {
        const p = report.safeParse(raw);
        if (!p.success || new Set(p.data.header.metrics.map((m) => m.key)).size !== 3) invalid();
        return { httpStatus: response.status, report: p.data };
      }
      if (kind === "inventory.get") {
        const native = item.omit({ sku: true }).safeParse(raw);
        if (!native.success) invalid();
        const p = item.safeParse({ ...native.data, sku: v.sku });
        if (!p.success) invalid();
        return { httpStatus: response.status, item: p.data };
      }
      const p = z
        .object({
          inventoryItems: z.array(item).max(v.limit!).default([]),
          total: number.optional(),
          size: number.optional(),
          next: z.string().optional(),
        })
        .safeParse(raw);
      if (!p.success) invalid();
      let nextOffset: number | null = null;
      if (p.data.next) {
        try {
          const u = new URL(p.data.next);
          const offset = u.searchParams.get("offset"),
            limit = u.searchParams.get("limit");
          if (
            u.origin !== "https://api.ebay.com" ||
            u.pathname !== "/sell/inventory/v1/inventory_item" ||
            u.username ||
            u.password ||
            u.hash ||
            !offset ||
            !/^\d+$/.test(offset) ||
            Number(offset) <= v.offset! ||
            Number(offset) > 100000 ||
            limit !== String(v.limit) ||
            [...u.searchParams.keys()].some((k) => k !== "offset" && k !== "limit") ||
            u.searchParams.getAll("offset").length !== 1 ||
            u.searchParams.getAll("limit").length !== 1
          )
            invalid();
          nextOffset = Number(offset);
        } catch {
          invalid();
        }
      }
      return {
        httpStatus: response.status,
        items: p.data.inventoryItems,
        ...(p.data.total !== undefined ? { total: p.data.total } : {}),
        ...(p.data.size !== undefined ? { size: p.data.size } : {}),
        nextOffset,
      };
    },
  });
}
export const ebaySellProvider: ProviderPackage = {
  id: "ebay-sell",
  version: "1.0.0",
  apiMajor: 1,
  operations: [operation("inventory.list"), operation("inventory.get"), operation("traffic.daily")],
};
