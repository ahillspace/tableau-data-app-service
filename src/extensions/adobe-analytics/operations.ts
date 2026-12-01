import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const pageRange = z.number().int().min(0).max(10000);
const id = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,256}$/)
  .refine((v) => v !== "." && v !== "..");
const component = z.string().regex(/^[A-Za-z0-9_./:-]{1,256}$/);
const paging = {
  limit: z.number().int().min(1).max(100).default(25),
  page: pageRange.default(0),
};
const options = z.strictObject({
  companyId: id,
  reportSuiteId: id,
  dimension: component.default("variables/daterangeday"),
  metricIds: z.array(component).min(1).max(10).default(["metrics/pageviews"]),
  segmentId: id.optional(),
});
const suite = z.object({
  rsid: z.string(),
  id: z.string().optional(),
  name: z.string().optional(),
  currency: z.string().optional(),
  timezoneZoneinfo: z.string().optional(),
});
const metadata = z.object({
  id: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  category: z.string().optional(),
});
const report = z.object({
  totalPages: z.number().int().nonnegative(),
  firstPage: z.boolean(),
  lastPage: z.boolean(),
  numberOfElements: z.number().int().nonnegative(),
  number: z.number().int().nonnegative(),
  totalElements: z.number().int().nonnegative(),
  columns: z.object({
    dimension: z.object({ id: z.string(), type: z.string().optional() }).optional(),
    columnIds: z.array(z.string()).max(10),
    columnErrors: z
      .array(
        z.object({
          columnId: z.string(),
          errorCode: z
            .enum([
              "unauthorized_metric",
              "unauthorized_dimension",
              "unauthorized_dimension_global",
              "anomaly_detection_failure_unexpected_item_count",
              "anomaly_detection_failure_tsa_service",
              "not_enabled_metric",
              "not_enabled_dimension",
              "not_enabled_dimension_global",
              "UNKNOWN",
            ])
            .catch("UNKNOWN"),
        }),
      )
      .max(10)
      .optional(),
  }),
  rows: z
    .array(
      z.object({
        itemId: z.string(),
        value: z.string(),
        data: z.array(z.number().finite().nullable()).max(10),
      }),
    )
    .max(100),
  summaryData: z
    .object({
      totals: z.array(z.number().finite().nullable()).max(10),
      filteredTotals: z.array(z.number().finite().nullable()).max(10).optional(),
    })
    .optional(),
});
const discovery = z.object({
  imsOrgs: z
    .array(
      z.object({
        companies: z
          .array(z.object({ globalCompanyId: z.string(), companyName: z.string().optional() }))
          .max(1000),
      }),
    )
    .max(100),
});
function operation(
  name:
    | "company.get"
    | "report-suites.list"
    | "dimensions.list"
    | "metrics.list"
    | "segments.get"
    | "reports.run",
) {
  const reporting = name === "reports.run",
    suites = name === "report-suites.list";
  const input = reporting
    ? z
        .strictObject({
          ...paging,
          from: z.iso.datetime({ offset: false }),
          to: z.iso.datetime({ offset: false }),
        })
        .refine(
          (v) =>
            Date.parse(v.from) < Date.parse(v.to) &&
            Date.parse(v.to) - Date.parse(v.from) <= 366 * 86400000,
          "Use an increasing absolute range of at most 366 days",
        )
    : suites
      ? z.strictObject(paging)
      : z.strictObject({});
  const result = reporting
    ? report
    : suites
      ? z.array(suite).max(100)
      : name === "company.get"
        ? z.object({ globalCompanyId: z.string(), companyName: z.string().optional() })
        : name === "segments.get"
          ? z.object({ id: z.string(), name: z.string(), rsid: z.string().optional() })
          : z.array(metadata).max(5000);
  return defineOperation({
    name: `adobe-analytics.${name}`,
    contractMajor: 1,
    description:
      "Read approved Adobe Analytics 2.0 metadata or one bounded fixed-definition aggregate report with company and suite binding.",
    requirements: {
      apiHosts: ["https://analytics.adobe.io"],
      authentication: ["client_credentials"],
      credentialPlacements: ["bearer-client-id"],
      connection: true,
    },
    input,
    options: options.refine((v) => name !== "segments.get" || !!v.segmentId, "Bind a segment ID"),
    output: z.object({
      httpStatus: z.number().int(),
      outcome: z.enum(["success", "partial"]),
      result,
      nextPage: z.number().int().nullable(),
      limitReached: z.boolean(),
    }),
    example: reporting ? { from: "2026-01-01T00:00:00Z", to: "2026-01-15T00:00:00Z" } : {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams();
      let endpoint = "";
      let body: string | undefined;
      if (reporting) {
        endpoint = "reports";
        body = JSON.stringify({
          rsid: options.reportSuiteId,
          dimension: options.dimension,
          globalFilters: [
            {
              type: "dateRange",
              dateRange: `${String(v.from).replace(/Z$/, "")}/${String(v.to).replace(/Z$/, "")}`,
            },
            ...(options.segmentId ? [{ type: "segment", segmentId: options.segmentId }] : []),
          ],
          metricContainer: {
            metrics: options.metricIds.map((id, index) => ({ id, columnId: String(index) })),
          },
          settings: { limit: v.limit, page: v.page, dimensionSort: "asc" },
        });
      } else if (suites) {
        endpoint = "reportsuites/collections/suites";
        q.set("rsids", options.reportSuiteId);
        q.set("limit", String(v.limit));
        q.set("page", String(v.page));
      } else if (name === "segments.get")
        endpoint = `segments/${encodeURIComponent(options.segmentId!)}`;
      else {
        endpoint = name === "dimensions.list" ? "dimensions" : "metrics";
        q.set("rsid", options.reportSuiteId);
      }
      const response = await upstream.request({
        host: "https://analytics.adobe.io",
        path:
          name === "company.get"
            ? "/discovery/me"
            : `/api/${encodeURIComponent(options.companyId)}/${endpoint}${q.size ? `?${q}` : ""}`,
        method: reporting ? "POST" : "GET",
        headers: [
          ["accept", "application/json"],
          ["x-global-company-id", options.companyId],
          ...(reporting ? [["content-type", "application/json"] as [string, string]] : []),
        ],
        ...(body ? { body } : {}),
      });
      const raw = await readProviderJson(response, "AdobeAnalytics");
      let selected = raw;
      if (name === "company.get") {
        const d = discovery.safeParse(raw);
        if (!d.success)
          throw new ServiceError(
            502,
            "adobe-analytics-invalid-response",
            "Adobe returned unexpected company discovery",
            { upstream: "may-have-been-sent" },
          );
        selected = d.data.imsOrgs
          .flatMap((o) => o.companies)
          .find((c) => c.globalCompanyId === options.companyId);
      }
      const parsed = result.safeParse(selected);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "adobe-analytics-invalid-response",
          "Adobe returned an unexpected bounded Analytics response",
          { upstream: "may-have-been-sent" },
        );
      if (
        suites &&
        (parsed.data as z.output<typeof suite>[]).some((s) => s.rsid !== options.reportSuiteId)
      )
        throw new ServiceError(
          502,
          "adobe-analytics-binding-mismatch",
          "Adobe returned a suite outside the binding",
          { upstream: "may-have-been-sent" },
        );
      if (name === "segments.get" && (parsed.data as { id: string }).id !== options.segmentId)
        throw new ServiceError(
          502,
          "adobe-analytics-binding-mismatch",
          "Adobe returned a different segment",
          { upstream: "may-have-been-sent" },
        );
      let nextPage: number | null = null;
      if (reporting) {
        const r = parsed.data as z.output<typeof report>;
        if (
          r.number !== v.page ||
          r.rows.length > Number(v.limit) ||
          r.numberOfElements !== r.rows.length ||
          r.columns.dimension?.id !== options.dimension ||
          r.columns.columnIds.length !== options.metricIds.length ||
          r.columns.columnIds.some((value, index) => value !== String(index)) ||
          r.rows.some((row) => row.data.length !== options.metricIds.length)
        )
          throw new ServiceError(
            502,
            "adobe-analytics-invalid-response",
            "Adobe report exceeded its bound or changed column identity",
            { upstream: "may-have-been-sent" },
          );
        if (!r.lastPage) nextPage = r.number + 1;
      } else if (suites) {
        const rows = parsed.data as unknown[];
        if (rows.length > Number(v.limit))
          throw new ServiceError(
            502,
            "adobe-analytics-invalid-response",
            "Adobe exceeded the requested suite page",
            { upstream: "may-have-been-sent" },
          );
        if (rows.length === Number(v.limit)) nextPage = Number(v.page) + 1;
      }
      const continuation = numericContinuation(nextPage, pageRange);
      return {
        httpStatus: response.status,
        outcome:
          reporting && (parsed.data as z.output<typeof report>).columns.columnErrors?.length
            ? ("partial" as const)
            : ("success" as const),
        result: parsed.data,
        nextPage: continuation.cursor,
        limitReached: continuation.limitReached,
      };
    },
  });
}
export const adobeAnalyticsProvider: ProviderPackage = {
  id: "adobe-analytics",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("company.get"),
    operation("report-suites.list"),
    operation("dimensions.list"),
    operation("metrics.list"),
    operation("segments.get"),
    operation("reports.run"),
  ],
};
