import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import {
  buildWarehouseSelect,
  selectReport,
  warehouseBase,
  warehouseIdentifier,
  warehouseReports,
  warehouseSubmit,
} from "../warehouse-reporting.ts";

const queryId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const options = z
  .strictObject({
    apiBase: warehouseBase("/v1"),
    reports: warehouseReports,
    catalog: warehouseIdentifier.optional(),
    schema: warehouseIdentifier.optional(),
    user: z
      .string()
      .regex(/^[A-Za-z0-9_.@-]{1,128}$/)
      .optional(),
  })
  .refine(
    (v) => v.reports.every((r) => r.relation.length <= 3),
    "Trino relation paths have at most catalog/schema/table components",
  );
const column = z.object({ name: z.string().max(128), type: z.string().max(1024) });
const columns = z.array(column).max(50);
const cell = z.union([
  z.string().max(65536),
  z
    .number()
    .finite()
    .refine((v) => !Number.isInteger(v) || Number.isSafeInteger(v)),
  z.boolean(),
  z.null(),
]);
const data = z.array(z.array(cell).max(50)).max(10000);
const wire = z.object({
  id: queryId,
  nextUri: z.string().max(4096).nullable().optional(),
  columns: columns.nullable().optional(),
  data: data.nullable().optional(),
  stats: z.object({ state: z.string().max(64) }).optional(),
  error: z
    .object({
      errorCode: z.number().int().optional(),
      errorName: z
        .string()
        .regex(/^[A-Z0-9_]{1,128}$/)
        .optional(),
      errorType: z
        .string()
        .regex(/^[A-Z0-9_]{1,128}$/)
        .optional(),
    })
    .nullable()
    .optional(),
  warnings: z.array(z.json()).max(100).optional(),
});
const output = z.object({
  httpStatus: z.number().int(),
  queryId,
  outcome: z.enum(["pending", "complete", "failed", "partial-failed", "unsupported"]),
  state: z.string().optional(),
  columns,
  data,
  nextUri: z.string().nullable(),
  warningCount: z.number().int(),
  error: z
    .object({
      errorCode: z.number().int().optional(),
      errorName: z.string().optional(),
      errorType: z.string().optional(),
    })
    .optional(),
  diagnostic: z.enum(["continuation-rejected", "session-update-unsupported"]).optional(),
});
export function trinoContinuation(uri: string, base: string, id: string) {
  try {
    const u = new URL(uri),
      b = new URL(base);
    const prefix = `${b.pathname}/statement/`;
    if (
      u.origin !== b.origin ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      !u.pathname.startsWith(prefix)
    )
      return null;
    const parts = u.pathname.slice(prefix.length).split("/");
    if (
      parts.length !== 4 ||
      !["queued", "executing"].includes(parts[0]!) ||
      parts[1] !== id ||
      !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)) ||
      !/^\d+$/.test(parts[3]!)
    )
      return null;
    return u.pathname.slice(b.pathname.length);
  } catch {
    return null;
  }
}
function operation(page: boolean) {
  return defineOperation({
    name: `trino.statements.${page ? "page" : "submit"}`,
    contractMajor: 1,
    description:
      "One inline Trino statement response page for a fixed generated SELECT report; no session mutations, spooling, blind replay or automatic continuation.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input: page
      ? z.strictObject({
          reportId: z.string(),
          queryId,
          nextUri: z.string().max(4096),
          columns: columns.default([]),
        })
      : warehouseSubmit,
    output,
    example: page
      ? {
          reportId: "report",
          queryId: "20260101_000000_00001_abc",
          nextUri: "https://tenant.invalid/v1/statement/executing/20260101_000000_00001_abc/slug/1",
        }
      : { reportId: "report" },
    async run({ input, options, upstream }) {
      const v = input as {
        reportId: string;
        parameters?: Record<string, string | number | boolean>;
        queryId?: string;
        nextUri?: string;
        columns?: z.output<typeof columns>;
      };
      const report = selectReport(options.reports, v.reportId);
      const path = page ? trinoContinuation(v.nextUri!, options.apiBase, v.queryId!) : "/statement";
      if (!path)
        throw new ServiceError(
          400,
          "trino-continuation-not-allowed",
          "Continuation must be the exact configured coordinator statement path for this query",
        );
      const sql = page ? undefined : buildWarehouseSelect(report, v.parameters!);
      let confirmed = v.queryId;
      try {
        const response = await upstream.request({
          host: options.apiBase,
          path,
          method: page ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ["X-Trino-Source", "tdas-reporting"],
            ["X-Trino-Time-Zone", "UTC"],
            ...(page ? [] : [["content-type", "text/plain; charset=utf-8"] as [string, string]]),
            ...(options.catalog ? [["X-Trino-Catalog", options.catalog] as [string, string]] : []),
            ...(options.schema ? [["X-Trino-Schema", options.schema] as [string, string]] : []),
            ...(options.user ? [["X-Trino-User", options.user] as [string, string]] : []),
          ],
          ...(sql ? { body: sql } : {}),
        });
        const raw = await readProviderJson(response, "Trino");
        if (raw && typeof raw === "object" && "id" in raw) {
          const parsedId = queryId.safeParse(raw.id);
          if (parsedId.success && !confirmed) confirmed = parsedId.data;
        }
        const parsed = wire.safeParse(raw);
        if (!parsed.success)
          throw new ServiceError(
            502,
            "trino-invalid-response",
            "Trino returned an unsupported inline result envelope",
          );
        const r = parsed.data;
        if (v.queryId && r.id !== v.queryId)
          throw new ServiceError(
            502,
            "trino-query-mismatch",
            "Trino returned a different query ID",
          );
        const selected = r.columns ?? v.columns ?? [];
        if (
          selected.length &&
          (selected.length !== report.columns.length ||
            selected.some((c, i) => c.name !== report.columns[i]))
        )
          throw new ServiceError(
            502,
            "trino-column-mismatch",
            "Trino returned columns outside the configured report",
          );
        const rows = r.data ?? [];
        if (rows.length > report.maxRows || rows.some((row) => row.length !== selected.length))
          throw new ServiceError(
            502,
            "trino-invalid-response",
            "Trino result rows differ from the configured schema or row bound",
          );
        const session = response.headers.some(([key]) =>
          /^x-trino-(?:set-|clear-|started-|added-|deallocated-|reset-|original-role)/i.test(key),
        );
        const continuation = r.nextUri ? trinoContinuation(r.nextUri, options.apiBase, r.id) : null;
        const diagnostic = session
          ? ("session-update-unsupported" as const)
          : r.nextUri && !continuation
            ? ("continuation-rejected" as const)
            : undefined;
        return {
          httpStatus: response.status,
          queryId: r.id,
          outcome: r.error
            ? rows.length
              ? ("partial-failed" as const)
              : ("failed" as const)
            : diagnostic
              ? ("unsupported" as const)
              : r.nextUri
                ? ("pending" as const)
                : ("complete" as const),
          ...(r.stats ? { state: r.stats.state } : {}),
          columns: selected,
          data: rows,
          nextUri: r.error || diagnostic ? null : (r.nextUri ?? null),
          warningCount: r.warnings?.length ?? 0,
          ...(r.error ? { error: r.error } : {}),
          ...(diagnostic ? { diagnostic } : {}),
        };
      } catch (error) {
        if (error instanceof ServiceError)
          throw new ServiceError(error.status, error.code, error.message, {
            upstream: "may-have-been-sent",
            ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
            ...(error.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
            ...(confirmed ? { confirmedResource: { kind: "trino-query", id: confirmed } } : {}),
          });
        throw new ServiceError(
          502,
          "trino-transport-unknown",
          "Trino request outcome could not be verified; do not blindly resubmit",
          {
            upstream: "may-have-been-sent",
            ...(confirmed ? { confirmedResource: { kind: "trino-query", id: confirmed } } : {}),
          },
        );
      }
    },
  });
}
export const trinoProvider: ProviderPackage = {
  id: "trino",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
