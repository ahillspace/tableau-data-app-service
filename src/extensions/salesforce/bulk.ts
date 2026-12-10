import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJsonBody } from "../http-json.ts";
import { defineOperation } from "../provider.ts";
import { readBulkCsv } from "./bulk-csv.ts";
import { salesforceOptions } from "./config.ts";

const jobId = z.string().regex(/^750[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/);
const locator = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => v !== "null" && !/[\r\n\0]/.test(v));
const job = z.object({
  id: jobId,
  state: z.enum(["UploadComplete", "InProgress", "JobComplete", "Failed", "Aborted"]),
  operation: z.enum(["query", "queryAll"]).optional(),
  object: z.string().optional(),
  createdDate: z.string().optional(),
  systemModstamp: z.string().optional(),
  apiVersion: z.number().optional(),
  contentType: z.literal("CSV").optional(),
  columnDelimiter: z.string().optional(),
  lineEnding: z.string().optional(),
  numberRecordsProcessed: z.number().int().nonnegative().optional(),
  retries: z.number().int().nonnegative().optional(),
  totalProcessingTime: z.number().nonnegative().optional(),
});
const output = z.object({
  outcome: z.enum(["pending", "complete", "failed", "aborted", "error", "unknown", "rate-limited"]),
  httpStatus: z.number().int().optional(),
  jobId: jobId.optional(),
  job: job.optional(),
  columns: z.array(z.string()).optional(),
  rows: z.array(z.array(z.string())).optional(),
  locator: locator.nullable().optional(),
  numberOfRecords: z.number().int().nonnegative().optional(),
  errorCode: z.string().optional(),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  upstream: z.literal("may-have-been-sent"),
});
const codes = new Set([
  "INVALID_SESSION_ID",
  "INVALID_QUERY_LOCATOR",
  "INVALIDJOB",
  "INVALIDJOBSTATE",
  "INVALIDENTITY",
  "MALFORMED_QUERY",
  "INSUFFICIENT_ACCESS",
  "NOT_FOUND",
  "REQUEST_LIMIT_EXCEEDED",
  "QUERY_TIMEOUT",
  "INVALID_FIELD",
]);
function operation<I extends z.ZodType>(
  name: string,
  input: I,
  example: z.JSONType,
  description: string,
  kind: "create" | "get" | "abort" | "results",
) {
  return defineOperation({
    name: `salesforce.bulk.query.${name}`,
    contractMajor: 1,
    description,
    requirements: { authentication: ["authorization_code", "static"], connection: true },
    options: salesforceOptions,
    input,
    output,
    example,
    async run({ upstream, input, options }) {
      const values = input as {
        jobId?: string;
        soql?: string;
        operation?: string;
        locator?: string;
        maxRecords?: number;
      };
      let confirmed = values.jobId;
      let httpStatus: number | undefined;
      const known = () => ({
        ...(confirmed ? { jobId: confirmed } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        upstream: "may-have-been-sent" as const,
      });
      try {
        const base = `/services/data/v${options.apiVersion}/jobs/query`;
        let path = kind === "create" ? base : `${base}/${values.jobId}`;
        if (kind === "results")
          path += `/results?${new URLSearchParams({ maxRecords: String(values.maxRecords), ...(values.locator ? { locator: values.locator } : {}) })}`;
        const body =
          kind === "create"
            ? {
                operation: values.operation,
                query: values.soql,
                contentType: "CSV",
                columnDelimiter: "COMMA",
                lineEnding: "LF",
              }
            : kind === "abort"
              ? { state: "Aborted" }
              : undefined;
        const response = await upstream.request({
          method: kind === "create" ? "POST" : kind === "abort" ? "PATCH" : "GET",
          host: options.tenantOrigin,
          path,
          headers: [
            ["accept", kind === "results" ? "text/csv" : "application/json"],
            ["accept-encoding", "identity"],
            ...(body ? [["content-type", "application/json"] as [string, string]] : []),
          ],
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        httpStatus = response.status;
        if (response.status === 429) {
          response.body.destroy();
          const raw = response.headers.find(([k]) => k.toLowerCase() === "retry-after")?.[1];
          const seconds = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
          return {
            outcome: "rate-limited" as const,
            ...known(),
            errorCode: "REQUEST_LIMIT_EXCEEDED",
            ...(Number.isSafeInteger(seconds) ? { retryAfterSeconds: seconds } : {}),
          };
        }
        if (response.status < 200 || response.status >= 300) {
          let raw: unknown;
          try {
            raw = await readProviderJsonBody(response, "Salesforce");
          } catch {
            /* HTTP failure is confirmed even if its optional error body is unreadable. */
          }
          const code =
            Array.isArray(raw) &&
            typeof raw[0]?.errorCode === "string" &&
            codes.has(raw[0].errorCode)
              ? raw[0].errorCode
              : "BULK_HTTP_ERROR";
          return { outcome: "error" as const, ...known(), errorCode: code };
        }
        if (kind === "results") {
          const type = response.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1];
          if (!type || !/^text\/csv(?:;|$)/i.test(type)) {
            response.body.destroy();
            return {
              outcome: "error" as const,
              ...known(),
              errorCode: "BULK_CONTENT_TYPE_INVALID",
            };
          }
          const rawLocator = response.headers.find(
            ([k]) => k.toLowerCase() === "sforce-locator",
          )?.[1];
          const count = response.headers.find(
            ([k]) => k.toLowerCase() === "sforce-numberofrecords",
          )?.[1];
          if (
            rawLocator === undefined ||
            (rawLocator !== "null" && !locator.safeParse(rawLocator).success) ||
            !count ||
            !/^\d+$/.test(count) ||
            !Number.isSafeInteger(Number(count))
          ) {
            response.body.destroy();
            return {
              outcome: "error" as const,
              ...known(),
              errorCode: "BULK_RESULT_HEADERS_INVALID",
            };
          }
          const csv = await readBulkCsv(response, values.maxRecords!);
          if (csv.rows.length !== Number(count))
            return {
              outcome: "error" as const,
              ...known(),
              errorCode: "BULK_RECORD_COUNT_MISMATCH",
            };
          return {
            outcome: "complete" as const,
            ...known(),
            ...csv,
            locator: rawLocator === "null" ? null : rawLocator,
            numberOfRecords: Number(count),
          };
        }
        const raw = await readProviderJsonBody(response, "Salesforce");
        if (
          kind === "create" &&
          raw &&
          typeof raw === "object" &&
          "id" in raw &&
          jobId.safeParse(raw.id).success
        )
          confirmed = raw.id as string;
        const parsed = job.safeParse(raw);
        if (!parsed.success || parsed.data.id !== confirmed)
          return {
            outcome: "unknown" as const,
            ...known(),
            errorCode: "BULK_JOB_RESPONSE_INVALID",
          };
        const state = parsed.data.state;
        return {
          outcome:
            state === "JobComplete"
              ? ("complete" as const)
              : state === "Failed"
                ? ("failed" as const)
                : state === "Aborted"
                  ? ("aborted" as const)
                  : ("pending" as const),
          ...known(),
          job: parsed.data,
          ...(state === "Failed" ? { errorCode: "BULK_JOB_FAILED" } : {}),
        };
      } catch (error) {
        if (error instanceof ServiceError && error.upstream === "not-sent") throw error;
        return {
          outcome: "unknown" as const,
          ...known(),
          errorCode:
            error instanceof ServiceError && error.code === "salesforce-bulk-response-too-large"
              ? "BULK_RESULT_TOO_LARGE"
              : error instanceof ServiceError && error.code === "salesforce-bulk-invalid-csv"
                ? "BULK_CSV_INVALID"
                : "BULK_RESPONSE_UNAVAILABLE",
        };
      }
    },
  });
}
export const salesforceBulkOperations = [
  operation(
    "create",
    z.strictObject({
      soql: z
        .string()
        .trim()
        .min(1)
        .max(100000)
        .refine((v) => /^select\s/i.test(v), "Bulk Query requires a SELECT query"),
      operation: z.enum(["query", "queryAll"]).default("query"),
    }),
    { soql: "SELECT Id, Name FROM Account" },
    "Create one asynchronous CSV query job; queryAll explicitly includes deleted/archived rows. Never resubmit automatically after an uncertain create.",
    "create",
  ),
  operation(
    "get",
    z.strictObject({ jobId }),
    { jobId: "750000000000001AAA" },
    "Read one query job state/counters; pending states are explicit, and Failed/Aborted are terminal outcomes. No automatic polling.",
    "get",
  ),
  operation(
    "abort",
    z.strictObject({ jobId }),
    { jobId: "750000000000001AAA" },
    "Explicitly abort a pending query job as its creator or Manage Data Integrations user; does not delete result data or mutate business records.",
    "abort",
  ),
  operation(
    "results",
    z.strictObject({
      jobId,
      locator: locator.optional(),
      maxRecords: z.number().int().min(1).max(10000).default(1000),
    }),
    { jobId: "750000000000001AAA", maxRecords: 1000 },
    "Read one completed CSV result set with opaque locator continuation and string cells, bounded at 8 MiB/10,000 rows/500 columns. Requires the creation API version and COMMA format.",
    "results",
  ),
];
