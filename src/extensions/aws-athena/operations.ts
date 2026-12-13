import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const apiHost = (region: string) => `https://athena.${region}.amazonaws.com`;

const region = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
]);
const queryId = z.string().min(1).max(128).regex(/^\S+$/);
const namespace = z.string().min(1).max(255);
const options = z.strictObject({
  region,
  workgroup: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/),
  catalog: namespace,
  database: namespace,
  queryExecutionIds: z
    .array(queryId)
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length, "query IDs must be unique"),
});
const token = z.string().min(1).max(1024);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const status = z.object({
  State: z.enum(["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"]),
  SubmissionDateTime: z.number().optional(),
  CompletionDateTime: z.number().optional(),
  AthenaError: z
    .object({
      ErrorCategory: z.number().int().optional(),
      ErrorType: z.number().int().optional(),
      Retryable: z.boolean().optional(),
    })
    .optional(),
});
const execution = z.object({
  QueryExecutionId: queryId,
  WorkGroup: z.string(),
  QueryExecutionContext: z.object({ Catalog: z.string(), Database: z.string() }),
  StatementType: z.string().optional(),
  SubstatementType: z.string().optional(),
  Status: status,
  Statistics: z
    .object({
      EngineExecutionTimeInMillis: count.optional(),
      DataScannedInBytes: count.optional(),
      TotalExecutionTimeInMillis: count.optional(),
      QueryQueueTimeInMillis: count.optional(),
      ServicePreProcessingTimeInMillis: count.optional(),
      QueryPlanningTimeInMillis: count.optional(),
      ServiceProcessingTimeInMillis: count.optional(),
      ResultReuseInformation: z.object({ ReusedPreviousResult: z.boolean().optional() }).optional(),
      DpuCount: z.number().optional(),
    })
    .optional(),
  EngineVersion: z
    .object({
      EffectiveEngineVersion: z.string().optional(),
      SelectedEngineVersion: z.string().optional(),
    })
    .optional(),
});
const column = z.object({
  Name: z.string(),
  Type: z.string(),
  Label: z.string().optional(),
  CatalogName: z.string().optional(),
  SchemaName: z.string().optional(),
  TableName: z.string().optional(),
  Precision: z.number().int().optional(),
  Scale: z.number().int().optional(),
  Nullable: z.string().optional(),
  CaseSensitive: z.boolean().optional(),
});
const result = z.object({
  ResultSet: z.object({
    Rows: z.array(z.object({ Data: z.array(z.object({ VarCharValue: z.string().optional() })) })),
    ResultSetMetadata: z.object({ ColumnInfo: z.array(column) }),
  }),
  NextToken: token.optional(),
  UpdateCount: count.optional(),
});
const unprocessed = z.object({ QueryExecutionId: queryId, ErrorCode: z.string().optional() });
function invalid() {
  return new ServiceError(
    502,
    "aws-athena-invalid-response",
    "Athena returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
function allowed(id: string, o: z.output<typeof options>) {
  if (!o.queryExecutionIds.includes(id))
    throw new ServiceError(
      400,
      "invalid-input",
      "Query execution is not configured for this operation",
      { upstream: "not-sent" },
    );
}
function bound(value: z.output<typeof execution>, o: z.output<typeof options>) {
  if (
    !o.queryExecutionIds.includes(value.QueryExecutionId) ||
    value.WorkGroup !== o.workgroup ||
    value.QueryExecutionContext.Catalog !== o.catalog ||
    value.QueryExecutionContext.Database !== o.database
  )
    throw new ServiceError(
      403,
      "aws-athena-scope-mismatch",
      "Athena execution does not match the configured reporting scope",
      { upstream: "may-have-been-sent" },
    );
}
async function request(context: ProviderContext, region: string, action: string, body: unknown) {
  const response = await context.upstream.request({
    host: apiHost(region),
    path: "/",
    method: "POST",
    headers: [
      ["content-type", "application/x-amz-json-1.1"],
      ["x-amz-target", `AmazonAthena.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (response.status === 429) return readProviderJson(response, "AWS-Athena");
  if (response.status < 200 || response.status >= 300) {
    const body = await readProviderJsonBody(response, "AWS-Athena");
    const parsed = z
      .object({ __type: z.string().optional(), code: z.string().optional() })
      .safeParse(body);
    const code = parsed.success
      ? (parsed.data.__type ?? parsed.data.code ?? "").split("#").at(-1)
      : undefined;
    if (code === "TooManyRequestsException" || code === "ThrottlingException")
      throw new ServiceError(
        429,
        "aws-athena-rate-limited",
        "Athena throttled the read; it was not retried",
        { upstream: "may-have-been-sent", upstreamStatus: response.status },
      );
    throw new ServiceError(502, "aws-athena-http-error", "Athena rejected the reporting request", {
      upstream: "may-have-been-sent",
      upstreamStatus: response.status,
    });
  }
  return readProviderJson(response, "AWS-Athena");
}
async function get(context: ProviderContext, id: string, o: z.output<typeof options>) {
  allowed(id, o);
  const parsed = z
    .object({ QueryExecution: execution })
    .safeParse(await request(context, o.region, "GetQueryExecution", { QueryExecutionId: id }));
  if (!parsed.success || parsed.data.QueryExecution.QueryExecutionId !== id) throw invalid();
  bound(parsed.data.QueryExecution, o);
  return parsed.data;
}
const requirements = {
  awsJsonService: "athena" as const,
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  connection: true,
};
const errors = [
  "aws-athena-http-error",
  "aws-athena-rate-limited",
  "aws-athena-invalid-response",
  "aws-athena-response-too-large",
  "aws-athena-scope-mismatch",
  "aws-athena-query-not-succeeded",
];
export const athenaProvider: ProviderPackage = {
  id: "aws-athena",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "aws-athena.queries.get",
      contractMajor: 1,
      description: "Read metadata/status for one preapproved Athena execution in a fixed namespace",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({ queryExecutionId: queryId }),
      output: z.object({ QueryExecution: execution }),
      example: { queryExecutionId: "11111111-1111-4111-8111-111111111111" },
      errors,
      run: (context) => get(context, context.input.queryExecutionId, context.options),
    }),
    defineOperation({
      name: "aws-athena.queries.list",
      contractMajor: 1,
      description:
        "Read metadata for the operator's preapproved Athena executions, with explicit partial failures",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({}),
      output: z.object({
        QueryExecutions: z.array(execution),
        UnprocessedQueryExecutionIds: z.array(unprocessed),
        partial: z.boolean(),
      }),
      example: {},
      errors,
      async run(context) {
        const parsed = z
          .object({
            QueryExecutions: z.array(execution),
            UnprocessedQueryExecutionIds: z.array(unprocessed),
          })
          .safeParse(
            await request(context, context.options.region, "BatchGetQueryExecution", {
              QueryExecutionIds: context.options.queryExecutionIds,
            }),
          );
        if (!parsed.success) throw invalid();
        for (const value of parsed.data.QueryExecutions) bound(value, context.options);
        const ids = [
          ...parsed.data.QueryExecutions.map((q) => q.QueryExecutionId),
          ...parsed.data.UnprocessedQueryExecutionIds.map((q) => q.QueryExecutionId),
        ];
        if (
          ids.length !== context.options.queryExecutionIds.length ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => !context.options.queryExecutionIds.includes(id))
        )
          throw invalid();
        return { ...parsed.data, partial: parsed.data.UnprocessedQueryExecutionIds.length > 0 };
      },
    }),
    defineOperation({
      name: "aws-athena.queries.results",
      contractMajor: 1,
      description:
        "Read one page of existing successful Athena DATA_ROWS after verifying execution scope",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({
        queryExecutionId: queryId,
        maxResults: z.number().int().min(1).max(1000).default(100),
        nextToken: token.optional(),
      }),
      output: result,
      example: { queryExecutionId: "11111111-1111-4111-8111-111111111111", maxResults: 100 },
      errors,
      async run(context) {
        const metadata = await get(context, context.input.queryExecutionId, context.options);
        if (metadata.QueryExecution.Status.State !== "SUCCEEDED")
          throw new ServiceError(
            409,
            "aws-athena-query-not-succeeded",
            "Athena query results require a succeeded execution",
            { upstream: "may-have-been-sent" },
          );
        const parsed = result.safeParse(
          await request(context, context.options.region, "GetQueryResults", {
            QueryExecutionId: context.input.queryExecutionId,
            QueryResultType: "DATA_ROWS",
            MaxResults: context.input.maxResults,
            ...(context.input.nextToken ? { NextToken: context.input.nextToken } : {}),
          }),
        );
        if (
          !parsed.success ||
          (parsed.data.NextToken === context.input.nextToken && parsed.data.NextToken !== undefined)
        )
          throw invalid();
        return parsed.data;
      },
    }),
  ],
};
