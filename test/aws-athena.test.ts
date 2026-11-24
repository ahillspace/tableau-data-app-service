import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/aws-athena.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { athenaProvider } from "../src/extensions/aws-athena/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const queryExecutionId = "11111111-1111-4111-8111-111111111111";
const options = {
  region: "us-east-1",
  workgroup: "reporting",
  catalog: "AwsDataCatalog",
  database: "analytics",
  queryExecutionIds: [queryExecutionId],
};
const execution = {
  QueryExecutionId: queryExecutionId,
  WorkGroup: "reporting",
  QueryExecutionContext: { Catalog: "AwsDataCatalog", Database: "analytics" },
  Status: { State: "SUCCEEDED" },
  StatementType: "DML",
};
const op = (name: string) =>
  athenaProvider.operations.find((o) => o.name === `aws-athena.queries.${name}`)!;
async function run(
  name: string,
  input: unknown,
  bodies: unknown[],
  captures: ProviderRequest[] = [],
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        assert.ok(bodies.length);
        return { status, headers, body: Readable.from([JSON.stringify(bodies.shift())]) };
      },
    },
  });
}
test("Athena exact-region SigV4 template and three reporting contracts are discoverable", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [athenaProvider] });
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "aws-sigv4",
    service: "athena",
    region: "us-east-1",
  });
  assert.equal(athenaProvider.operations.length, 3);
  for (const o of athenaProvider.operations) o.input.parse(o.example);
});
test("query metadata sends AWS JSON RPC and strips SQL, parameters, output locations and error text", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "get",
      { queryExecutionId },
      [
        {
          QueryExecution: {
            ...execution,
            Query: "select secret",
            ExecutionParameters: ["secret"],
            ResultConfiguration: { OutputLocation: "s3://private/results" },
            Status: {
              ...execution.Status,
              StateChangeReason: "secret",
              AthenaError: { ErrorMessage: "secret", ErrorCategory: 1, Retryable: false },
            },
            Statistics: { DataScannedInBytes: 1000, DataManifestLocation: "s3://private/manifest" },
          },
        },
      ],
      captures,
    ),
    {
      QueryExecution: {
        ...execution,
        Status: { State: "SUCCEEDED", AthenaError: { ErrorCategory: 1, Retryable: false } },
        Statistics: { DataScannedInBytes: 1000 },
      },
    },
  );
  assert.equal(captures.length, 1);
  assert.equal(captures[0]?.host, "https://athena.us-east-1.amazonaws.com");
  assert.equal(captures[0]?.path, "/");
  assert.equal(captures[0]?.method, "POST");
  assert.deepEqual(captures[0]?.headers, [
    ["content-type", "application/x-amz-json-1.1"],
    ["x-amz-target", "AmazonAthena.GetQueryExecution"],
  ]);
  assert.deepEqual(JSON.parse(String(captures[0]?.body)), { QueryExecutionId: queryExecutionId });
});
test("fixed query batch preserves explicit partial outcomes without error messages", async () => {
  assert.deepEqual(
    await run("list", {}, [
      {
        QueryExecutions: [],
        UnprocessedQueryExecutionIds: [
          { QueryExecutionId: queryExecutionId, ErrorCode: "AccessDenied", ErrorMessage: "secret" },
        ],
      },
    ]),
    {
      QueryExecutions: [],
      UnprocessedQueryExecutionIds: [
        { QueryExecutionId: queryExecutionId, ErrorCode: "AccessDenied" },
      ],
      partial: true,
    },
  );
  assert.deepEqual(
    await run("list", {}, [{ QueryExecutions: [execution], UnprocessedQueryExecutionIds: [] }]),
    { QueryExecutions: [execution], UnprocessedQueryExecutionIds: [], partial: false },
  );
  await assert.rejects(
    run("list", {}, [{ QueryExecutions: [], UnprocessedQueryExecutionIds: [] }]),
    { code: "aws-athena-invalid-response" },
  );
});
test("results verify successful fixed namespace first, preserving header, null and decimal string cells", async () => {
  const captures: ProviderRequest[] = [];
  const result = {
    ResultSet: {
      Rows: [
        { Data: [{ VarCharValue: "amount" }] },
        { Data: [{ VarCharValue: "123456789012345.67890" }] },
        { Data: [{}] },
      ],
      ResultSetMetadata: {
        ColumnInfo: [{ Name: "amount", Type: "decimal", Precision: 30, Scale: 5 }],
      },
    },
    NextToken: "next",
    UpdateCount: 0,
  };
  assert.deepEqual(
    await run(
      "results",
      { queryExecutionId, nextToken: "opaque+previous", maxResults: 5 },
      [{ QueryExecution: execution }, result],
      captures,
    ),
    result,
  );
  assert.equal(captures.length, 2);
  assert.equal(captures[1]?.headers?.[1]?.[1], "AmazonAthena.GetQueryResults");
  assert.deepEqual(JSON.parse(String(captures[1]?.body)), {
    QueryExecutionId: queryExecutionId,
    QueryResultType: "DATA_ROWS",
    MaxResults: 5,
    NextToken: "opaque+previous",
  });
});
test("unapproved IDs do not send, mismatched scope and incomplete queries stop before result reads", async () => {
  const captures: ProviderRequest[] = [];
  await assert.rejects(run("get", { queryExecutionId: "unapproved" }, [], captures), {
    code: "invalid-input",
    upstream: "not-sent",
  });
  assert.equal(captures.length, 0);
  for (const changed of [
    { WorkGroup: "other" },
    { QueryExecutionContext: { Catalog: "AwsDataCatalog", Database: "other" } },
  ])
    await assert.rejects(
      run(
        "results",
        { queryExecutionId },
        [{ QueryExecution: { ...execution, ...changed } }],
        captures,
      ),
      { code: "aws-athena-scope-mismatch" },
    );
  await assert.rejects(
    run(
      "results",
      { queryExecutionId },
      [{ QueryExecution: { ...execution, Status: { State: "RUNNING" } } }],
      captures,
    ),
    { code: "aws-athena-query-not-succeeded" },
  );
  assert.equal(captures.length, 3);
  assert.equal(
    op("results").input.safeParse({ queryExecutionId, query: "select *", workgroup: "other" })
      .success,
    false,
  );
});
test("AWS throttles are recognized even on HTTP400 and never replayed", async () => {
  const captures: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "get",
      { queryExecutionId },
      [{ __type: "aws#TooManyRequestsException", message: "secret" }],
      captures,
      400,
    ),
    { code: "aws-athena-rate-limited", upstreamStatus: 400 },
  );
  assert.equal(captures.length, 1);
  await assert.rejects(
    run("get", { queryExecutionId }, ["ignored"], [], 429, [["Retry-After", "9"]]),
    { code: "aws-athena-rate-limited", retryAfterSeconds: 9 },
  );
  await assert.rejects(
    run(
      "get",
      { queryExecutionId },
      [{ __type: "InvalidRequestException", message: "private" }],
      [],
      400,
    ),
    { code: "aws-athena-http-error", upstreamStatus: 400 },
  );
});
