import { z } from "zod";
import { bigquery, googleOperation, queryString } from "./rest.ts";

// Keep the native v2 REST representation of INT64, NUMERIC, nested and repeated values.
const decimal = z.string().regex(/^\d+$/);
const row = z.object({ f: z.array(z.object({ v: z.json() })) });
const projectId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,253}$/);
const datasetId = z.string().regex(/^[\p{L}\p{M}\p{N}_]{1,1024}$/u);
const tableId = z.string().regex(/^[\p{L}\p{M}\p{N}\p{Zs}_$@-]{1,1024}$/u);
const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
const location = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);
const dataset = { projectId, datasetId };
const table = { ...dataset, tableId };
const pagination = {
  pageToken: z.string().min(1).max(8192).optional(),
  maxResults: z.int().min(1).max(1000).default(100),
};
const fields = z.array(z.string().min(1).max(1024)).min(1).max(100).optional();
const example = { projectId: "example-project", datasetId: "reporting", tableId: "sales" };
const tableRef = z.object({ projectId: z.string(), datasetId: z.string(), tableId: z.string() });
const jobRef = z.object({
  projectId: z.string(),
  jobId: z.string(),
  location: z.string().optional(),
});
const schema = z
  .object({
    fields: z.array(z.object({ name: z.string(), type: z.string() }).catchall(z.json())).optional(),
  })
  .catchall(z.json());
const errorDetail = z
  .object({ reason: z.string().optional(), message: z.string().optional() })
  .catchall(z.json());
const results = {
  jobComplete: z.boolean().optional(),
  jobReference: jobRef.optional(),
  schema: schema.optional(),
  totalRows: decimal.optional(),
  totalBytesProcessed: decimal.optional(),
  pageToken: z.string().optional(),
  rows: z.array(row).optional(),
  errors: z.array(errorDetail).optional(),
};
const queryResponse = z
  .object({ kind: z.literal("bigquery#queryResponse"), ...results })
  .catchall(z.json());
const scalarType = z.enum([
  "BOOL",
  "INT64",
  "FLOAT64",
  "NUMERIC",
  "BIGNUMERIC",
  "STRING",
  "BYTES",
  "DATE",
  "DATETIME",
  "TIME",
  "TIMESTAMP",
  "GEOGRAPHY",
  "JSON",
]);
const parameters = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/),
      type: scalarType,
      value: z.string().nullable(),
    }),
  )
  .min(1)
  .max(1000)
  .refine(
    (all) => new Set(all.map((p) => p.name.toLowerCase())).size === all.length,
    "Query parameter names must be unique",
  )
  .optional();
const queryInputs = {
  projectId,
  query: z.string().min(1).max(1_048_576),
  parameters,
  location: location.optional(),
  maximumBytesBilled: decimal.optional(),
};
const querySettings = {
  maxResults: pagination.maxResults,
  timeoutMs: z.int().min(0).max(20000).default(10000),
  requestId: z.uuid().optional(),
  useQueryCache: z.boolean().optional(),
};
const queryInput = z.strictObject({ ...queryInputs, ...querySettings });
const estimateInput = z.strictObject(queryInputs);
function queryRequest(
  {
    projectId,
    parameters,
    ...settings
  }: z.output<typeof estimateInput> | z.output<typeof queryInput>,
  dryRun: boolean,
) {
  return {
    method: "POST" as const,
    path: `/projects/${encodeURIComponent(projectId)}/queries`,
    body: {
      ...settings,
      dryRun,
      useLegacySql: false,
      ...(parameters
        ? {
            parameterMode: "NAMED",
            queryParameters: parameters.map(({ name, type, value }) => ({
              name,
              parameterType: { type },
              parameterValue: { value },
            })),
          }
        : {}),
    },
  };
}
function datasetPath(projectId: string, datasetId: string) {
  return `/projects/${encodeURIComponent(projectId)}/datasets/${encodeURIComponent(datasetId)}`;
}
function tablePath(projectId: string, datasetId: string, tableId: string) {
  return `${datasetPath(projectId, datasetId)}/tables/${encodeURIComponent(tableId)}`;
}
export const bigqueryOperations = [
  googleOperation(
    bigquery,
    "bigquery.datasets.list",
    "List one page of datasets visible in a project, retaining unreachable regions.",
    z.strictObject({
      projectId,
      ...pagination,
      filter: z.string().max(4096).optional(),
      all: z.boolean().optional(),
    }),
    z
      .object({
        kind: z.literal("bigquery#datasetList"),
        datasets: z
          .array(
            z
              .object({
                datasetReference: z.object({ projectId: z.string(), datasetId: z.string() }),
              })
              .catchall(z.json()),
          )
          .optional(),
        nextPageToken: z.string().optional(),
        unreachable: z.array(z.string()).optional(),
      })
      .catchall(z.json()),
    { projectId: example.projectId },
    ({ projectId, ...q }) => ({
      path: `/projects/${encodeURIComponent(projectId)}/datasets${queryString(q)}`,
    }),
  ),
  googleOperation(
    bigquery,
    "bigquery.tables.list",
    "List one page of tables in a dataset.",
    z.strictObject({ ...dataset, ...pagination }),
    z
      .object({
        kind: z.literal("bigquery#tableList"),
        tables: z.array(z.object({ tableReference: tableRef }).catchall(z.json())).optional(),
        nextPageToken: z.string().optional(),
      })
      .catchall(z.json()),
    { projectId: example.projectId, datasetId: example.datasetId },
    ({ projectId, datasetId, ...q }) => ({
      path: `${datasetPath(projectId, datasetId)}/tables${queryString(q)}`,
    }),
  ),
  googleOperation(
    bigquery,
    "bigquery.tables.get",
    "Read table metadata and schema.",
    z.strictObject(table),
    z
      .object({
        kind: z.literal("bigquery#table"),
        tableReference: tableRef,
        schema: schema.optional(),
      })
      .catchall(z.json()),
    example,
    ({ projectId, datasetId, tableId }) => ({
      path:
        tablePath(projectId, datasetId, tableId) +
        queryString({
          fields:
            "kind,tableReference,type,friendlyName,description,location,numRows,numBytes,lastModifiedTime,timePartitioning,rangePartitioning,clustering,schema",
        }),
    }),
  ),
  googleOperation(
    bigquery,
    "bigquery.tables.rows",
    "Read one page of table rows in native field order.",
    z.strictObject({ ...table, ...pagination, selectedFields: fields }),
    z
      .object({
        kind: z.literal("bigquery#tableDataList"),
        rows: z.array(row).optional(),
        totalRows: decimal.optional(),
        pageToken: z.string().optional(),
      })
      .catchall(z.json()),
    example,
    ({ projectId, datasetId, tableId, selectedFields, ...q }) => ({
      path:
        tablePath(projectId, datasetId, tableId) +
        "/data" +
        queryString({ ...q, selectedFields: selectedFields?.join(",") }),
    }),
  ),
  googleOperation(
    bigquery,
    "bigquery.query.estimate",
    "Validate GoogleSQL and request a dry-run byte estimate.",
    estimateInput,
    queryResponse,
    { projectId: example.projectId, query: "SELECT 1 AS count" },
    (input) => queryRequest(input, true),
  ),
  googleOperation(
    bigquery,
    "bigquery.query.run",
    "Submit GoogleSQL once and return the first response, including a pending job reference.",
    queryInput,
    queryResponse,
    {
      projectId: example.projectId,
      query: "SELECT @value AS amount",
      parameters: [{ name: "value", type: "INT64", value: "42" }],
      maximumBytesBilled: "10000000",
    },
    (input) => queryRequest(input, false),
  ),
  googleOperation(
    bigquery,
    "bigquery.query.results",
    "Read a running query's status or one result page at the original location.",
    z.strictObject({
      projectId,
      jobId,
      location: location.optional(),
      ...pagination,
      timeoutMs: querySettings.timeoutMs,
    }),
    z
      .object({ kind: z.literal("bigquery#getQueryResultsResponse"), ...results })
      .catchall(z.json()),
    { projectId: example.projectId, jobId: "job_42", location: "EU" },
    ({ projectId, jobId, ...q }) => ({
      path: `/projects/${encodeURIComponent(projectId)}/queries/${encodeURIComponent(jobId)}${queryString(q)}`,
    }),
  ),
  googleOperation(
    bigquery,
    "bigquery.jobs.get",
    "Read job identity, state, final error and statistics.",
    z.strictObject({ projectId, jobId, location: location.optional() }),
    z
      .object({
        kind: z.literal("bigquery#job"),
        jobReference: jobRef,
        status: z
          .object({
            state: z.string(),
            errorResult: errorDetail.optional(),
            errors: z.array(errorDetail).optional(),
          })
          .catchall(z.json()),
      })
      .catchall(z.json()),
    { projectId: example.projectId, jobId: "job_42", location: "EU" },
    ({ projectId, jobId, location }) => ({
      path: `/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}${queryString({ location, fields: "kind,jobReference,status,statistics(creationTime,startTime,endTime,totalBytesProcessed,query(totalBytesBilled,totalBytesProcessed,cacheHit,statementType))" })}`,
    }),
  ),
];
