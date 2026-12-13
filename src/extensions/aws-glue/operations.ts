import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const apiHost = (region: string) => `https://glue.${region}.amazonaws.com`;

const region = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
]);
const name = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const options = z.strictObject({
  region,
  catalogId: z.string().regex(/^\d{12}$/),
  database: name,
  jobName: name.optional(),
  qualityTable: name.optional(),
});
const token = z.string().min(1).max(16384);
const page = z.strictObject({
  nextToken: token.optional(),
  limit: z.int().min(1).max(100).default(25),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  awsJsonService: "glue" as const,
  connection: true,
};
const errors = [
  "aws-glue-http-error",
  "aws-glue-rate-limited",
  "aws-glue-invalid-response",
  "aws-glue-response-too-large",
  "aws-glue-scope-mismatch",
  "invalid-input",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "aws-glue-invalid-response",
    "Glue returned an invalid metadata response",
    { upstream: "may-have-been-sent" },
  );
}
function scope(): never {
  throw new ServiceError(
    403,
    "aws-glue-scope-mismatch",
    "Glue metadata does not match the configured catalog/database/table/job",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function request(
  c: ProviderContext,
  o: z.output<typeof options>,
  action: string,
  body: unknown,
) {
  const r = await c.upstream.request({
    host: apiHost(o.region),
    path: "/",
    method: "POST",
    headers: [
      ["content-type", "application/x-amz-json-1.1"],
      ["x-amz-target", `AWSGlue.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (r.status === 400) {
    const p = z
      .object({ __type: z.string().optional() })
      .safeParse(await readProviderJsonBody(r, "AWS-Glue"));
    if (
      p.success &&
      ["ThrottlingException", "TooManyRequestsException"].includes(
        (p.data.__type ?? "").split("#").at(-1)!,
      )
    )
      throw new ServiceError(
        429,
        "aws-glue-rate-limited",
        "Glue throttled the read; no retry was made",
        { upstream: "may-have-been-sent", upstreamStatus: 400 },
      );
    throw new ServiceError(502, "aws-glue-http-error", "Glue rejected the metadata read", {
      upstream: "may-have-been-sent",
      upstreamStatus: 400,
    });
  }
  const value = await readProviderJson(r, "AWS-Glue");
  const before = z.object({ NextToken: z.string() }).safeParse(body);
  const after = z.object({ NextToken: z.string() }).safeParse(value);
  if (before.success && after.success && before.data.NextToken === after.data.NextToken) invalid();
  return value;
}
const column = z.object({ Name: z.string(), Type: z.string().optional() });
const table = z.object({
  Name: z.string(),
  DatabaseName: z.string().optional(),
  CatalogId: z.string().optional(),
  TableType: z.string().optional(),
  CreateTime: z.number().optional(),
  UpdateTime: z.number().optional(),
  VersionId: z.string().optional(),
  IsRegisteredWithLakeFormation: z.boolean().optional(),
  StorageDescriptor: z
    .object({
      Columns: z.array(column).max(10000).optional(),
      Compressed: z.boolean().optional(),
      StoredAsSubDirectories: z.boolean().optional(),
    })
    .optional(),
  PartitionKeys: z.array(column).max(1000).optional(),
});
function checkTable(t: z.output<typeof table>, o: z.output<typeof options>) {
  if (
    (t.DatabaseName !== undefined && t.DatabaseName !== o.database) ||
    (t.CatalogId !== undefined && t.CatalogId !== o.catalogId)
  )
    scope();
}
const source = z.object({
  GlueTable: z.object({
    CatalogId: z.string().optional(),
    DatabaseName: z.string(),
    TableName: z.string(),
  }),
});
function qualitySource(o: z.output<typeof options>) {
  if (!o.qualityTable)
    throw new ServiceError(400, "invalid-input", "Configure one qualityTable for this binding", {
      upstream: "not-sent",
    });
  return {
    GlueTable: { CatalogId: o.catalogId, DatabaseName: o.database, TableName: o.qualityTable },
  };
}
function checkSource(s: z.output<typeof source>, o: z.output<typeof options>) {
  if (
    s.GlueTable.DatabaseName !== o.database ||
    s.GlueTable.TableName !== o.qualityTable ||
    (s.GlueTable.CatalogId !== undefined && s.GlueTable.CatalogId !== o.catalogId)
  )
    scope();
}
const quality = z.object({
  ResultId: z.string(),
  DataSource: source,
  StartedOn: z.number().optional(),
  JobName: z.string().optional(),
  JobRunId: z.string().optional(),
  EvaluationRunMode: z.string().optional(),
});
export const awsglueProvider: ProviderPackage = {
  id: "aws-glue",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "aws-glue.catalogs.list",
      contractMajor: 1,
      description:
        "One catalog metadata page below the fixed account root; no connection parameters, policies or storage locations.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: page,
      output: z.object({
        CatalogList: z
          .array(
            z.object({
              CatalogId: z.string().optional(),
              Name: z.string().optional(),
              CreateTime: z.number().optional(),
              UpdateTime: z.number().optional(),
            }),
          )
          .max(100),
        NextToken: token.optional(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        return parse(
          z.object({
            CatalogList: z
              .array(
                z.object({
                  CatalogId: z.string().optional(),
                  Name: z.string().optional(),
                  CreateTime: z.number().optional(),
                  UpdateTime: z.number().optional(),
                }),
              )
              .max(c.input.limit),
            NextToken: token.optional(),
          }),
          await request(c, c.options, "GetCatalogs", {
            ParentCatalogId: c.options.catalogId,
            Recursive: false,
            MaxResults: c.input.limit,
            ...(c.input.nextToken ? { NextToken: c.input.nextToken } : {}),
          }),
        );
      },
    }),
    defineOperation({
      name: "aws-glue.databases.list",
      contractMajor: 1,
      description:
        "One names-only database page within the fixed catalog; no database locations, parameters or permissions.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: page,
      output: z.object({
        DatabaseList: z.array(z.object({ Name: z.string() })).max(100),
        NextToken: token.optional(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        return parse(
          z.object({
            DatabaseList: z.array(z.object({ Name: z.string() })).max(c.input.limit),
            NextToken: token.optional(),
          }),
          await request(c, c.options, "GetDatabases", {
            CatalogId: c.options.catalogId,
            AttributesToGet: ["NAME"],
            MaxResults: c.input.limit,
            ...(c.input.nextToken ? { NextToken: c.input.nextToken } : {}),
          }),
        );
      },
    }),
    defineOperation({
      name: "aws-glue.tables.list",
      contractMajor: 1,
      description:
        "One names/type-only table page in the fixed catalog/database; opaque native continuation only.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: page,
      output: z.object({
        TableList: z
          .array(z.object({ Name: z.string(), TableType: z.string().optional() }))
          .max(100),
        NextToken: token.optional(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        return parse(
          z.object({
            TableList: z
              .array(z.object({ Name: z.string(), TableType: z.string().optional() }))
              .max(c.input.limit),
            NextToken: token.optional(),
          }),
          await request(c, c.options, "GetTables", {
            CatalogId: c.options.catalogId,
            DatabaseName: c.options.database,
            AttributesToGet: ["NAME", "TABLE_TYPE"],
            MaxResults: c.input.limit,
            ...(c.input.nextToken ? { NextToken: c.input.nextToken } : {}),
          }),
        );
      },
    }),
    defineOperation({
      name: "aws-glue.table.get",
      contractMajor: 1,
      description:
        "One table columns/partition-key/type/version projection; no S3 location, SQL view text, parameters or SerDe configuration.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({ table: name }),
      output: z.object({ Table: table }),
      example: { table: "reporting" },
      errors,
      async run(c) {
        const p = parse(
          z.object({ Table: table }),
          await request(c, c.options, "GetTable", {
            CatalogId: c.options.catalogId,
            DatabaseName: c.options.database,
            Name: c.input.table,
          }),
        );
        checkTable(p.Table, c.options);
        if (p.Table.Name !== c.input.table) scope();
        return p;
      },
    }),
    defineOperation({
      name: "aws-glue.job-runs.list",
      contractMajor: 1,
      description:
        "One fixed job run-state/timing/capacity page; no arguments, error text, IAM policies or log locations.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: page,
      output: z.object({
        JobRuns: z
          .array(
            z.object({
              Id: z.string(),
              JobName: z.string(),
              JobRunState: z.string(),
              Attempt: z.int().optional(),
              StartedOn: z.number().optional(),
              LastModifiedOn: z.number().optional(),
              CompletedOn: z.number().optional(),
              ExecutionTime: z.int().optional(),
              DPUSeconds: z.number().optional(),
              WorkerType: z.string().optional(),
              NumberOfWorkers: z.int().optional(),
            }),
          )
          .max(100),
        NextToken: token.optional(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        if (!c.options.jobName)
          throw new ServiceError(
            400,
            "invalid-input",
            "Configure a fixed jobName for job metadata",
            { upstream: "not-sent" },
          );
        const p = parse(
          z.object({
            JobRuns: z
              .array(
                z.object({
                  Id: z.string(),
                  JobName: z.string(),
                  JobRunState: z.string(),
                  Attempt: z.int().optional(),
                  StartedOn: z.number().optional(),
                  LastModifiedOn: z.number().optional(),
                  CompletedOn: z.number().optional(),
                  ExecutionTime: z.int().optional(),
                  DPUSeconds: z.number().optional(),
                  WorkerType: z.string().optional(),
                  NumberOfWorkers: z.int().optional(),
                }),
              )
              .max(c.input.limit),
            NextToken: token.optional(),
          }),
          await request(c, c.options, "GetJobRuns", {
            JobName: c.options.jobName,
            MaxResults: c.input.limit,
            ...(c.input.nextToken ? { NextToken: c.input.nextToken } : {}),
          }),
        );
        if (p.JobRuns.some((r) => r.JobName !== c.options.jobName)) scope();
        return p;
      },
    }),
    defineOperation({
      name: "aws-glue.quality.results.list",
      contractMajor: 1,
      description:
        "One fixed table data-quality evaluation metadata page; does not evaluate rules or start paid jobs.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: page,
      output: z.object({ Results: z.array(quality).max(100), NextToken: token.optional() }),
      example: { limit: 25 },
      errors,
      async run(c) {
        const p = parse(
          z.object({ Results: z.array(quality).max(c.input.limit), NextToken: token.optional() }),
          await request(c, c.options, "ListDataQualityResults", {
            Filter: { DataSource: qualitySource(c.options) },
            MaxResults: c.input.limit,
            ...(c.input.nextToken ? { NextToken: c.input.nextToken } : {}),
          }),
        );
        for (const r of p.Results) checkSource(r.DataSource, c.options);
        return p;
      },
    }),
    defineOperation({
      name: "aws-glue.quality.result.get",
      contractMajor: 1,
      description:
        "One existing data-quality score/rule-status projection verified against the fixed Glue table, excluding rule SQL and evaluation messages.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({ resultId: z.string().min(1).max(255) }),
      output: z.object({
        ResultId: z.string(),
        DataSource: source,
        Score: z.number().min(0).max(1).optional(),
        StartedOn: z.number().optional(),
        CompletedOn: z.number().optional(),
        JobName: z.string().optional(),
        JobRunId: z.string().optional(),
        RuleResults: z
          .array(
            z.object({
              Result: z.enum(["PASS", "FAIL", "ERROR"]).optional(),
            }),
          )
          .max(10000)
          .optional(),
      }),
      example: { resultId: "operator-selected-result-id" },
      errors,
      async run(c) {
        qualitySource(c.options);
        const p = parse(
          z.object({
            ResultId: z.string(),
            DataSource: source,
            Score: z.number().min(0).max(1).optional(),
            StartedOn: z.number().optional(),
            CompletedOn: z.number().optional(),
            JobName: z.string().optional(),
            JobRunId: z.string().optional(),
            RuleResults: z
              .array(
                z.object({
                  Result: z.enum(["PASS", "FAIL", "ERROR"]).optional(),
                }),
              )
              .max(10000)
              .optional(),
          }),
          await request(c, c.options, "GetDataQualityResult", { ResultId: c.input.resultId }),
        );
        if (p.ResultId !== c.input.resultId) scope();
        checkSource(p.DataSource, c.options);
        if (p.DataSource.GlueTable.CatalogId !== c.options.catalogId) scope();
        return p;
      },
    }),
  ],
};
