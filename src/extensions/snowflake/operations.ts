import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const uuid = z.string().regex(/^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/);
const accountOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      url.hostname.endsWith(".snowflakecomputing.com") &&
      !url.hostname.includes("*") &&
      /^[a-z0-9_.-]+$/i.test(url.hostname) &&
      url.origin === value
    );
  } catch {
    return false;
  }
}, "Use the exact HTTPS Snowflake account origin without a path, wildcard, credentials or port");
const options = z.strictObject({
  accountOrigin,
  tokenType: z.enum(["PROGRAMMATIC_ACCESS_TOKEN", "OAUTH"]).default("PROGRAMMATIC_ACCESS_TOKEN"),
});
const safeCode = z.string().regex(/^[A-Za-z0-9_]{1,64}$/);
const metadata = z.record(z.string(), z.json());
const output = z.object({
  outcome: z.enum(["complete", "pending", "failed", "cancelled", "rate-limited", "unknown"]),
  httpStatus: z.number().int().optional(),
  requestId: uuid.optional(),
  statementHandle: uuid.optional(),
  code: safeCode.optional(),
  sqlState: z
    .string()
    .regex(/^[A-Za-z0-9]{0,5}$/)
    .optional(),
  partition: z.number().int().nonnegative().optional(),
  data: z.array(z.array(z.string().nullable())).optional(),
  resultSetMetaData: metadata.optional(),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  message: z.string(),
  upstream: z.enum(["not-sent", "may-have-been-sent"]),
});
type Result = z.input<typeof output>;
type Request = {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  requestId?: string | undefined;
  statementHandle?: string | undefined;
  partition?: number | undefined;
  cancel?: boolean;
};

/** One request/partition. Confirmed identities remain available after body validation or transport failure. */
async function execute(
  context: ProviderContext,
  config: z.output<typeof options>,
  request: Request,
): Promise<Result> {
  const known = {
    ...(request.requestId ? { requestId: request.requestId } : {}),
    ...(request.statementHandle ? { statementHandle: request.statementHandle } : {}),
    ...(request.partition !== undefined ? { partition: request.partition } : {}),
  };
  let httpStatus: number | undefined;
  try {
    const response = await context.upstream.request({
      host: `${config.accountOrigin}/api/v2`,
      method: request.method,
      path: request.path,
      headers: [
        ["content-type", "application/json"],
        ["accept", "application/json"],
        ["user-agent", "tdas-snowflake/1.0"],
        ["X-Snowflake-Authorization-Token-Type", config.tokenType],
      ],
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    });
    httpStatus = response.status;
    const retry = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : undefined;
    const retryHint =
      seconds !== undefined && Number.isSafeInteger(seconds) ? { retryAfterSeconds: seconds } : {};
    let body: unknown;
    try {
      const encoding = response.headers
        .find(([name]) => name.toLowerCase() === "content-encoding")?.[1]
        .toLowerCase()
        .trim();
      if (encoding && encoding !== "identity" && encoding !== "gzip") {
        response.body.destroy();
        throw new Error("Unsupported content encoding");
      }
      if (encoding === "gzip") {
        const decoded = createGunzip();
        const finished = pipeline(response.body, decoded).then(
          () => undefined,
          (error) => error as Error,
        );
        try {
          body = await readProviderJsonBody({ ...response, body: decoded }, "Snowflake");
          const failure = await finished;
          if (failure) throw failure;
        } finally {
          decoded.destroy();
          await finished;
        }
      } else body = await readProviderJsonBody(response, "Snowflake");
    } catch {
      return {
        ...known,
        ...retryHint,
        httpStatus,
        outcome:
          httpStatus === 429
            ? request.statementHandle
              ? "pending"
              : "rate-limited"
            : httpStatus === 422 || httpStatus === 408
              ? "failed"
              : "unknown",
        message: "Snowflake response could not be verified",
        upstream: "may-have-been-sent",
      };
    }
    const native = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const handle = uuid.safeParse(native.statementHandle);
    const code = safeCode.safeParse(native.code);
    const sqlState = z
      .string()
      .regex(/^[A-Za-z0-9]{0,5}$/)
      .safeParse(native.sqlState);
    const facts = {
      ...(handle.success ? { statementHandle: handle.data } : {}),
      ...(code.success ? { code: code.data } : {}),
      ...(sqlState.success ? { sqlState: sqlState.data } : {}),
    };
    const identity = { ...known, ...facts };
    // A mismatched handle is not accepted as the requested statement's result.
    if (
      request.statementHandle &&
      facts.statementHandle &&
      request.statementHandle !== facts.statementHandle
    )
      return {
        ...known,
        httpStatus,
        outcome: "unknown",
        message: "Snowflake returned a different statement handle",
        upstream: "may-have-been-sent",
      };
    if (httpStatus === 429)
      return {
        ...identity,
        ...retryHint,
        httpStatus,
        outcome: identity.statementHandle ? "pending" : "rate-limited",
        message: "Snowflake rate limit or pending execution; no retry was attempted",
        upstream: "may-have-been-sent",
      };
    if (httpStatus === 202 && identity.statementHandle)
      return {
        ...identity,
        httpStatus,
        outcome: "pending",
        message: "Statement execution is pending",
        upstream: "may-have-been-sent",
      };
    if (httpStatus === 408 || httpStatus === 422)
      return {
        ...identity,
        httpStatus,
        outcome: "failed",
        message:
          httpStatus === 408
            ? "Snowflake cancelled execution after its timeout"
            : "Snowflake reported a statement failure",
        upstream: "may-have-been-sent",
      };
    if (httpStatus < 200 || httpStatus >= 300)
      return {
        ...identity,
        httpStatus,
        outcome: "failed",
        message: "Snowflake returned an unsuccessful HTTP status",
        upstream: "may-have-been-sent",
      };
    if (request.cancel && httpStatus === 200 && (facts.code === "0" || facts.code === "000604"))
      return {
        ...identity,
        httpStatus,
        outcome: "cancelled",
        message: "Snowflake reported cancellation success",
        upstream: "may-have-been-sent",
      };
    const result = z
      .object({
        data: z.array(z.array(z.string().nullable())),
        resultSetMetaData: metadata.optional(),
      })
      .safeParse(body);
    if (httpStatus !== 200 || !result.success || !identity.statementHandle)
      return {
        ...identity,
        httpStatus,
        outcome: "unknown",
        message: "Snowflake result could not be verified",
        upstream: "may-have-been-sent",
      };
    return {
      ...identity,
      ...result.data,
      httpStatus,
      outcome: "complete",
      message: "One result partition was returned",
      upstream: "may-have-been-sent",
    };
  } catch (error) {
    return {
      ...known,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      outcome:
        error instanceof ServiceError && error.upstream === "not-sent" ? "failed" : "unknown",
      message: "Snowflake request failed; execution outcome may be unknown",
      upstream:
        error instanceof ServiceError
          ? (error.upstream ?? "may-have-been-sent")
          : "may-have-been-sent",
    };
  }
}

function operation<I extends z.ZodType>(
  name: string,
  input: I,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `snowflake.sql.${name}`,
    contractMajor: 1,
    description,
    requirements: { connection: true },
    options,
    input,
    output,
    example,
    errors: ["snowflake-invalid-response", "snowflake-response-too-large"],
    run(context) {
      return execute(context, context.options, request(context.input));
    },
  });
}
const exampleId = "00000000-0000-4000-8000-000000000001";
const contextName = z.string().min(1).max(1024);
export const snowflakeProvider: ProviderPackage = {
  id: "snowflake",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "submit",
      z.strictObject({
        requestId: uuid,
        statement: z.string().min(1).max(1000000),
        async: z.boolean().default(true),
        retry: z.boolean().default(false),
        timeout: z.number().int().min(1).max(604800).optional(),
        database: contextName.optional(),
        schema: contextName.optional(),
        warehouse: contextName.optional(),
        role: contextName.optional(),
        bindings: z
          .record(
            z.string().regex(/^[A-Za-z0-9_]+$/),
            z.strictObject({
              type: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
              value: z.string().nullable(),
            }),
          )
          .optional(),
      }),
      ({ requestId, async, retry, ...body }) => ({
        method: "POST",
        path: `/statements?${new URLSearchParams({ requestId, async: String(async), ...(retry ? { retry: "true" } : {}) })}`,
        body: { ...body, parameters: { MULTI_STATEMENT_COUNT: "1" } },
        requestId,
      }),
      { requestId: exampleId, statement: "select 1", async: true },
      "Submit one explicitly requested SQL statement with a caller-owned requestId. Never automatically retried; retry:true is an explicit identical-request recovery action.",
    ),
    operation(
      "status",
      z.strictObject({ statementHandle: uuid, requestId: uuid.optional() }),
      ({ statementHandle, requestId }) => ({
        method: "GET",
        path: `/statements/${statementHandle}${requestId ? `?${new URLSearchParams({ requestId })}` : ""}`,
        statementHandle,
        requestId,
      }),
      { statementHandle: exampleId },
      "Check one statement once and return its pending status or first result partition. No polling loop.",
    ),
    operation(
      "partition",
      z.strictObject({
        statementHandle: uuid,
        partition: z.number().int().nonnegative(),
        requestId: uuid.optional(),
      }),
      ({ statementHandle, partition, requestId }) => ({
        method: "GET",
        path: `/statements/${statementHandle}?${new URLSearchParams({ partition: String(partition), ...(requestId ? { requestId } : {}) })}`,
        statementHandle,
        partition,
        requestId,
      }),
      { statementHandle: exampleId, partition: 1 },
      "Read one explicit result partition. Retains strings and SQL NULL; does not download subsequent partitions.",
    ),
    operation(
      "cancel",
      z.strictObject({ statementHandle: uuid, requestId: uuid.optional() }),
      ({ statementHandle, requestId }) => ({
        method: "POST",
        path: `/statements/${statementHandle}/cancel${requestId ? `?${new URLSearchParams({ requestId })}` : ""}`,
        statementHandle,
        requestId,
        cancel: true,
      }),
      { statementHandle: exampleId },
      "Explicitly request cancellation of one statement. Preserve the handle and inspect the returned provider status; never replayed.",
    ),
  ],
};
