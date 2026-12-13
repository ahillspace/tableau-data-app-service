import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const apiHost = (region: string) => `https://redshift-data.${region}.amazonaws.com`;

const region = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
]);
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_$]{0,126}$/);
const statementId = z.string().regex(/^[a-z0-9]{8}(?:-[a-z0-9]{4}){3}-[a-z0-9]{12}(?::\d{1,2})?$/);
const options = z.strictObject({
  region,
  target: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("cluster"),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
      dbUser: identifier.optional(),
    }),
    z.strictObject({
      kind: z.literal("workgroup"),
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    }),
  ]),
  database: identifier,
  schema: identifier,
  statementIds: z
    .array(statementId)
    .min(1)
    .max(50)
    .refine((a) => new Set(a).size === a.length),
  maxRows: z.int().min(1).max(10000).default(1000),
  maxColumns: z.int().min(1).max(200).default(100),
});
const token = z.string().min(1).max(16384);
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  awsJsonService: "redshift-data" as const,
  connection: true,
};
const errors = [
  "aws-redshift-data-http-error",
  "aws-redshift-data-rate-limited",
  "aws-redshift-data-invalid-response",
  "aws-redshift-data-response-too-large",
  "aws-redshift-data-scope-mismatch",
  "invalid-input",
];
const column = z.object({
  name: z.string().optional(),
  label: z.string().optional(),
  typeName: z.string().optional(),
  schemaName: z.string().optional(),
  tableName: z.string().optional(),
  nullable: z.int().optional(),
  precision: z.int().optional(),
  scale: z.int().optional(),
  length: z.int().optional(),
  isCurrency: z.boolean().optional(),
  isSigned: z.boolean().optional(),
  isCaseSensitive: z.boolean().optional(),
});
const state = z.enum(["SUBMITTED", "PICKED", "STARTED", "FINISHED", "ABORTED", "FAILED"]);
const statement = z.object({
  Id: statementId,
  Database: z.string(),
  ClusterIdentifier: z.string().optional(),
  WorkgroupName: z.string().optional(),
  Status: state,
  CreatedAt: z.number().optional(),
  UpdatedAt: z.number().optional(),
  Duration: z.number().optional(),
  ResultRows: z.int().optional(),
  ResultSize: z.int().optional(),
  HasResultSet: z.boolean().optional(),
  ResultFormat: z.enum(["JSON", "CSV"]).optional(),
  hasError: z.boolean(),
});
const rawStatement = statement.omit({ hasError: true }).extend({ Error: z.string().optional() });
const wireCell = z.union([
  z.strictObject({ isNull: z.literal(true) }),
  z.strictObject({ booleanValue: z.boolean() }),
  z.strictObject({ longValue: z.int() }),
  z.strictObject({ doubleValue: z.number() }),
  z.strictObject({ stringValue: z.string() }),
  z.strictObject({
    blobValue: z.string().refine((v) => Buffer.from(v, "base64").toString("base64") === v),
  }),
]);
const cell = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("null") }),
  z.object({ kind: z.literal("boolean"), value: z.boolean() }),
  z.object({ kind: z.literal("long"), value: z.int() }),
  z.object({ kind: z.literal("double"), value: z.number() }),
  z.object({ kind: z.literal("string"), value: z.string() }),
  z.object({ kind: z.literal("blob-base64"), value: z.string() }),
]);
const result = z.object({
  columns: z.array(column).max(200),
  rows: z.array(z.array(cell)).max(10000),
  totalNumRows: z.int().optional(),
  nextToken: token.optional(),
  schemaProvenance: z.enum(["reported", "partial"]),
  columnsWithUnknownSchema: z.int(),
});
function invalid(): never {
  throw new ServiceError(
    502,
    "aws-redshift-data-invalid-response",
    "Redshift returned an invalid statement or typed result page",
    { upstream: "may-have-been-sent" },
  );
}
function mismatch(): never {
  throw new ServiceError(
    403,
    "aws-redshift-data-scope-mismatch",
    "Redshift statement/result does not match the fixed reporting scope",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
function allowed(id: string, o: z.output<typeof options>) {
  if (!o.statementIds.includes(id))
    throw new ServiceError(
      400,
      "invalid-input",
      "Statement is not in the operator-reviewed allowlist",
      { upstream: "not-sent" },
    );
}
function target(o: z.output<typeof options>) {
  return {
    Database: o.database,
    ...(o.target.kind === "workgroup"
      ? { WorkgroupName: o.target.name }
      : {
          ClusterIdentifier: o.target.name,
          ...(o.target.dbUser ? { DbUser: o.target.dbUser } : {}),
        }),
  };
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
      ["x-amz-target", `RedshiftData.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (r.status === 400) {
    const p = z
      .object({ __type: z.string().optional() })
      .safeParse(await readProviderJsonBody(r, "AWS-Redshift-Data"));
    if (
      p.success &&
      ["ThrottlingException", "TooManyRequestsException"].includes(
        (p.data.__type ?? "").split("#").at(-1)!,
      )
    )
      throw new ServiceError(
        429,
        "aws-redshift-data-rate-limited",
        "Redshift throttled the read; no retry was made",
        { upstream: "may-have-been-sent", upstreamStatus: 400 },
      );
    throw new ServiceError(
      502,
      "aws-redshift-data-http-error",
      "Redshift rejected the metadata/result read",
      { upstream: "may-have-been-sent", upstreamStatus: 400 },
    );
  }
  return readProviderJson(r, "AWS-Redshift-Data");
}
async function describe(c: ProviderContext, o: z.output<typeof options>, id: string) {
  allowed(id, o);
  const p = parse(rawStatement, await request(c, o, "DescribeStatement", { Id: id }));
  if (
    p.Id !== id ||
    p.Database !== o.database ||
    (o.target.kind === "workgroup"
      ? p.WorkgroupName !== o.target.name || !!p.ClusterIdentifier
      : p.ClusterIdentifier !== o.target.name || !!p.WorkgroupName)
  )
    mismatch();
  const { Error, ...safe } = p;
  return { ...safe, hasError: !!Error };
}
function typed(v: z.output<typeof wireCell>): z.output<typeof cell> {
  if ("isNull" in v) return { kind: "null" };
  if ("booleanValue" in v) return { kind: "boolean", value: v.booleanValue };
  if ("longValue" in v) return { kind: "long", value: v.longValue };
  if ("doubleValue" in v) return { kind: "double", value: v.doubleValue };
  if ("stringValue" in v) return { kind: "string", value: v.stringValue };
  return { kind: "blob-base64", value: v.blobValue };
}
export const awsredshiftdataProvider: ProviderPackage = {
  id: "aws-redshift-data",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "aws-redshift-data.tables.list",
      contractMajor: 1,
      description:
        "One metadata page in the fixed database/schema with IAM-derived temporary database authority, no SQL execution.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({
        nextToken: token.optional(),
        limit: z.int().min(1).max(100).default(25),
      }),
      output: z.object({
        tables: z
          .array(z.object({ name: z.string(), schema: z.string(), type: z.string().optional() }))
          .max(100),
        nextToken: token.optional(),
      }),
      example: { limit: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const p = parse(
          z.object({
            Tables: z
              .array(
                z.object({ name: z.string(), schema: z.string(), type: z.string().optional() }),
              )
              .max(i.limit),
            NextToken: token.optional(),
          }),
          await request(c, o, "ListTables", {
            ...target(o),
            SchemaPattern: o.schema,
            MaxResults: i.limit,
            ...(i.nextToken ? { NextToken: i.nextToken } : {}),
          }),
        );
        if (p.NextToken && p.NextToken === i.nextToken) invalid();
        return {
          tables: p.Tables.filter((t) => t.schema === o.schema),
          ...(p.NextToken ? { nextToken: p.NextToken } : {}),
        };
      },
    }),
    defineOperation({
      name: "aws-redshift-data.table.describe",
      contractMajor: 1,
      description:
        "One column metadata page for a literal fixed-schema table, excluding column defaults.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({
        table: identifier,
        nextToken: token.optional(),
        limit: z.int().min(1).max(100).default(25),
      }),
      output: z.object({
        table: z.string(),
        columns: z.array(column).max(100),
        nextToken: token.optional(),
      }),
      example: { table: "reporting", limit: 25 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        const p = parse(
          z.object({
            TableName: z.string().optional(),
            ColumnList: z.array(column).max(i.limit),
            NextToken: token.optional(),
          }),
          await request(c, o, "DescribeTable", {
            ...target(o),
            Schema: o.schema,
            Table: i.table,
            MaxResults: i.limit,
            ...(i.nextToken ? { NextToken: i.nextToken } : {}),
          }),
        );
        if (
          (p.TableName && p.TableName !== i.table) ||
          p.ColumnList.some((k) => k.schemaName && k.schemaName !== o.schema) ||
          (p.NextToken && p.NextToken === i.nextToken)
        )
          mismatch();
        return {
          table: i.table,
          columns: p.ColumnList,
          ...(p.NextToken ? { nextToken: p.NextToken } : {}),
        };
      },
    }),
    defineOperation({
      name: "aws-redshift-data.statement.get",
      contractMajor: 1,
      description:
        "Status/identity of an allowlisted existing statement, verifying fixed target/database and omitting SQL, parameters, secrets and raw errors.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({ statementId }),
      output: statement,
      example: { statementId: "00000000-0000-0000-0000-000000000001" },
      errors,
      run: (c) => describe(c, c.options, c.input.statementId),
    }),
    defineOperation({
      name: "aws-redshift-data.results.get",
      contractMajor: 1,
      description:
        "Reverify an allowlisted statement before one cached JSON result page, preserving typed cells and explicit schema-provenance limits; never execute SQL.",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({ statementId, nextToken: token.optional() }),
      output: z.object({
        statement,
        availability: z.enum([
          "pending",
          "failed",
          "no-result-set",
          "unknown-result-set",
          "unsupported-format",
          "available",
        ]),
        result: result.nullable(),
      }),
      example: { statementId: "00000000-0000-0000-0000-000000000001" },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          s = await describe(c, o, i.statementId);
        if (s.Status !== "FINISHED")
          return {
            statement: s,
            availability:
              s.Status === "FAILED" || s.Status === "ABORTED"
                ? ("failed" as const)
                : ("pending" as const),
            result: null,
          };
        if (s.HasResultSet === undefined)
          return { statement: s, availability: "unknown-result-set" as const, result: null };
        if (s.HasResultSet === false)
          return { statement: s, availability: "no-result-set" as const, result: null };
        if (s.ResultFormat === "CSV")
          return { statement: s, availability: "unsupported-format" as const, result: null };
        const p = parse(
          z.object({
            ColumnMetadata: z.array(column).min(1).max(o.maxColumns),
            Records: z.array(z.array(wireCell)).max(o.maxRows),
            TotalNumRows: z.int().optional(),
            NextToken: token.optional(),
          }),
          await request(c, o, "GetStatementResult", {
            Id: i.statementId,
            ...(i.nextToken ? { NextToken: i.nextToken } : {}),
          }),
        );
        if (
          p.Records.some((r) => r.length !== p.ColumnMetadata.length) ||
          (p.NextToken && p.NextToken === i.nextToken)
        )
          invalid();
        if (p.ColumnMetadata.some((col) => col.schemaName && col.schemaName !== o.schema))
          mismatch();
        const unknown = p.ColumnMetadata.filter((col) => !col.schemaName).length;
        return {
          statement: s,
          availability: "available" as const,
          result: {
            columns: p.ColumnMetadata,
            rows: p.Records.map((r) => r.map(typed)),
            ...(p.TotalNumRows !== undefined ? { totalNumRows: p.TotalNumRows } : {}),
            ...(p.NextToken ? { nextToken: p.NextToken } : {}),
            schemaProvenance: unknown ? ("partial" as const) : ("reported" as const),
            columnsWithUnknownSchema: unknown,
          },
        };
      },
    }),
  ],
};
