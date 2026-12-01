import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import {
  buildWarehouseSelect,
  selectReport,
  warehouseBase,
  warehouseReports,
  warehouseSubmit,
} from "../warehouse-reporting.ts";

const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const options = z.strictObject({ apiBase: warehouseBase("/api/v3"), reports: warehouseReports });
const job = z.object({
  jobState: z.enum([
    "NOT_SUBMITTED",
    "STARTING",
    "RUNNING",
    "COMPLETED",
    "CANCELED",
    "FAILED",
    "CANCELLATION_REQUESTED",
    "PLANNING",
    "PENDING",
    "METADATA_RETRIEVAL",
    "QUEUED",
    "ENGINE_START",
    "EXECUTION_PLANNING",
    "INVALID_STATE",
  ]),
  rowCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
});
const column = z.object({ name: z.string(), type: z.object({ name: z.string() }) });
const scalar = z.union([
  z.string().max(65536),
  z
    .number()
    .finite()
    .refine((v) => !Number.isInteger(v) || Number.isSafeInteger(v)),
  z.boolean(),
  z.null(),
]);
const result = z.object({
  rowCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  schema: z.array(column).max(50),
  rows: z.array(z.record(z.string(), scalar)).max(500),
});
const output = z.object({
  httpStatus: z.number().int(),
  jobId,
  outcome: z.enum(["submitted", "pending", "complete", "failed", "cancelled"]),
  job: job.optional(),
  schema: z.array(column).optional(),
  rows: z.array(z.record(z.string(), scalar)).optional(),
  rowCount: z.number().int().nonnegative().optional(),
  nextOffset: z.number().int().nullable().optional(),
});
function operation(kind: "submit" | "status" | "results") {
  return defineOperation({
    name: `dremio.jobs.${kind}`,
    contractMajor: 1,
    description:
      "One fixed-report Dremio Software SQL/job/result lifecycle step; no arbitrary SQL, automatic polling or replay.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input:
      kind === "submit"
        ? warehouseSubmit
        : kind === "status"
          ? z.strictObject({ jobId })
          : z.strictObject({
              jobId,
              reportId: z.string(),
              offset: z.number().int().min(0).max(9999).default(0),
              limit: z.number().int().min(1).max(500).default(100),
            }),
    output,
    example:
      kind === "submit"
        ? { reportId: "report" }
        : kind === "status"
          ? { jobId: "job123" }
          : { reportId: "report", jobId: "job123" },
    async run({ input, options, upstream }) {
      const v = input as {
        jobId?: string;
        reportId?: string;
        parameters?: Record<string, string | number | boolean>;
        offset?: number;
        limit?: number;
      };
      const report = kind !== "status" ? selectReport(options.reports, v.reportId!) : undefined;
      const sql = kind === "submit" ? buildWarehouseSelect(report!, v.parameters!) : undefined;
      if (kind === "results" && v.offset! >= report!.maxRows)
        throw new ServiceError(
          400,
          "dremio-offset-outside-report",
          "Offset exceeds the configured report row bound",
        );
      let confirmed = v.jobId;
      try {
        const request = async (path: string, body?: unknown) => {
          const response = await upstream.request({
            host: options.apiBase,
            path,
            method: body === undefined ? "GET" : "POST",
            headers: [
              ["accept", "application/json"],
              ...(body === undefined
                ? []
                : [["content-type", "application/json"] as [string, string]]),
            ],
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { response, raw: await readProviderJson(response, "Dremio") };
        };
        if (kind === "submit") {
          const { response, raw } = await request("/sql", { sql });
          const parsed = z.object({ id: jobId }).safeParse(raw);
          if (!parsed.success)
            throw new ServiceError(
              502,
              "dremio-invalid-response",
              "Dremio did not confirm a SQL job ID",
              { upstream: "may-have-been-sent" },
            );
          confirmed = parsed.data.id;
          return { httpStatus: response.status, jobId: confirmed, outcome: "submitted" as const };
        }
        const status = await request(`/job/${v.jobId}`);
        const parsed = job.safeParse(status.raw);
        if (!parsed.success)
          throw new ServiceError(
            502,
            "dremio-invalid-response",
            "Dremio returned an unexpected job state",
          );
        const state = parsed.data;
        const outcome =
          state.jobState === "COMPLETED"
            ? ("complete" as const)
            : state.jobState === "FAILED"
              ? ("failed" as const)
              : state.jobState === "CANCELED"
                ? ("cancelled" as const)
                : ("pending" as const);
        if (kind === "status" || outcome !== "complete")
          return { httpStatus: status.response.status, jobId: v.jobId!, outcome, job: state };
        if (state.rowCount !== undefined && state.rowCount > report!.maxRows)
          throw new ServiceError(
            502,
            "dremio-report-mismatch",
            "Dremio job exceeds the configured report bound",
          );
        const limit = Math.min(v.limit!, report!.maxRows - v.offset!);
        const page = await request(`/job/${v.jobId}/results?offset=${v.offset}&limit=${limit}`);
        const data = result.safeParse(page.raw);
        if (
          !data.success ||
          data.data.rows.length > limit ||
          (data.data.rows.length === 0
            ? v.offset! < data.data.rowCount
            : v.offset! + data.data.rows.length > data.data.rowCount) ||
          data.data.rowCount > report!.maxRows ||
          data.data.schema.length !== report!.columns.length ||
          data.data.schema.some((c, i) => c.name !== report!.columns[i])
        )
          throw new ServiceError(
            502,
            "dremio-invalid-results",
            "Dremio returned results outside the configured report",
          );
        for (const row of data.data.rows)
          if (Object.keys(row).some((k) => !report!.columns.includes(k)))
            throw new ServiceError(
              502,
              "dremio-invalid-results",
              "Dremio returned an unselected result column",
            );
        return {
          httpStatus: page.response.status,
          jobId: v.jobId!,
          outcome: "complete" as const,
          job: state,
          schema: data.data.schema,
          rows: data.data.rows,
          rowCount: data.data.rowCount,
          nextOffset:
            data.data.rows.length && v.offset! + data.data.rows.length < data.data.rowCount
              ? v.offset! + data.data.rows.length
              : null,
        };
      } catch (error) {
        if (error instanceof ServiceError)
          throw new ServiceError(error.status, error.code, error.message, {
            upstream: "may-have-been-sent",
            ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
            ...(error.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
            ...(confirmed ? { confirmedResource: { kind: "dremio-job", id: confirmed } } : {}),
          });
        throw new ServiceError(
          502,
          "dremio-transport-unknown",
          "Dremio request outcome could not be verified; do not blindly resubmit",
          {
            upstream: "may-have-been-sent",
            ...(confirmed ? { confirmedResource: { kind: "dremio-job", id: confirmed } } : {}),
          },
        );
      }
    },
  });
}
export const dremioProvider: ProviderPackage = {
  id: "dremio",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("submit"), operation("status"), operation("results")],
};
