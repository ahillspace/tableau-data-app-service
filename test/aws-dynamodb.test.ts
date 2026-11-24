import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/aws-dynamodb.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { dynamodbProvider } from "../src/extensions/aws-dynamodb/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  region: "us-east-1",
  tableName: "reports",
  partitionKey: { name: "tenant", value: "customer" },
  sortKey: { name: "report" },
  projection: ["tenant", "report", "amount", "details"],
};
const row = {
  tenant: { S: "customer" },
  report: { S: "2026-11" },
  amount: { N: "12345678901234567890.12345" },
  details: {
    M: {
      tags: { SS: ["monthly"] },
      empty: { NULL: true },
      values: { L: [{ BOOL: true }, { N: "1.50" }] },
    },
  },
};
const op = (name: string) =>
  dynamodbProvider.operations.find((o) => o.name === `aws-dynamodb.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  config: unknown = options,
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
}
test("DynamoDB SigV4 template and recursive typed outputs discover", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [dynamodbProvider] });
  assert.equal(dynamodbProvider.operations.length, 3);
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "aws-sigv4",
    service: "dynamodb",
    region: "us-east-1",
  });
  for (const o of dynamodbProvider.operations) o.input.parse(o.example);
});
test("table metadata projects keys/counts but excludes policies/encryption/replica endpoints", async () => {
  assert.deepEqual(
    await run(
      "table.get",
      {},
      {
        Table: {
          TableName: "reports",
          ItemCount: 10,
          TableSizeBytes: 200,
          KeySchema: [{ AttributeName: "tenant", KeyType: "HASH" }],
          SSEDescription: { KMSMasterKeyArn: "private" },
          Replicas: [{ secret: "x" }],
        },
      },
    ),
    {
      Table: {
        TableName: "reports",
        ItemCount: 10,
        TableSizeBytes: 200,
        KeySchema: [{ AttributeName: "tenant", KeyType: "HASH" }],
      },
    },
  );
});
test("GetItem fixes table/partition and native projection preserves decimal strings/maps/sets", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "items.get",
      { sortKey: "2026-11", consistentRead: true },
      {
        Item: { ...row, secret: { S: "private" } },
        ConsumedCapacity: { TableName: "reports", CapacityUnits: 1 },
      },
      captures,
    ),
    { Item: row, found: true, ConsumedCapacity: { TableName: "reports", CapacityUnits: 1 } },
  );
  assert.equal(captures[0]?.host, "https://dynamodb.us-east-1.amazonaws.com");
  assert.equal(captures[0]?.method, "POST");
  assert.equal(captures[0]?.path, "/");
  assert.deepEqual(captures[0]?.headers, [
    ["content-type", "application/x-amz-json-1.0"],
    ["x-amz-target", "DynamoDB_20120810.GetItem"],
  ]);
  const body = JSON.parse(String(captures[0]?.body));
  assert.deepEqual(body.Key, { tenant: { S: "customer" }, report: { S: "2026-11" } });
  assert.equal(body.ConsistentRead, true);
  assert.equal(body.ProjectionExpression, "#p0, #p1, #p2, #p3");
  assert.deepEqual(await run("items.get", { sortKey: "missing" }, {}), { found: false });
});
test("Query uses typed expressions and validates continuation partition/key schema before sending", async () => {
  const captures: ProviderRequest[] = [];
  const last = { tenant: { S: "customer" }, report: { S: "2026-11" } };
  assert.deepEqual(
    await run(
      "items.query",
      { limit: 10, sort: { operator: "BETWEEN", value: "2026-01", upper: "2026-12" } },
      { Items: [row], Count: 1, ScannedCount: 1, LastEvaluatedKey: last },
      captures,
    ),
    { Items: [row], Count: 1, ScannedCount: 1, LastEvaluatedKey: last },
  );
  const body = JSON.parse(String(captures[0]?.body));
  assert.equal(body.Select, "SPECIFIC_ATTRIBUTES");
  assert.equal(body.KeyConditionExpression, "#pk = :pk AND #sk BETWEEN :sk AND :upper");
  assert.deepEqual(body.ExpressionAttributeValues, {
    ":pk": { S: "customer" },
    ":sk": { S: "2026-01" },
    ":upper": { S: "2026-12" },
  });
  const sent: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "items.query",
      { lastEvaluatedKey: { tenant: { S: "other" }, report: { S: "x" } } },
      {},
      sent,
    ),
    { code: "invalid-input", upstream: "not-sent" },
  );
  assert.equal(sent.length, 0);
  await assert.rejects(
    run(
      "items.query",
      { lastEvaluatedKey: last },
      {
        Items: [],
        Count: 0,
        ScannedCount: 0,
        LastEvaluatedKey: { report: { S: "2026-11" }, tenant: { S: "customer" } },
      },
    ),
    { code: "aws-dynamodb-invalid-response" },
  );
});
test("configured index retains the same fixed partition and forces eventual consistency", async () => {
  const indexOptions = {
    ...options,
    index: {
      name: "by-status",
      partitionKey: { name: "tenant", value: "customer" },
      sortKey: { name: "status" },
    },
    projection: [...options.projection, "status"],
  };
  assert.equal(
    op("items.query").options.safeParse({
      ...indexOptions,
      index: { ...indexOptions.index, partitionKey: { name: "status", value: "published" } },
    }).success,
    false,
  );
  const captures: ProviderRequest[] = [];
  await run(
    "items.query",
    {},
    { Items: [{ ...row, status: { S: "published" } }], Count: 1, ScannedCount: 1 },
    captures,
    indexOptions,
  );
  const body = JSON.parse(String(captures[0]?.body));
  assert.equal(body.IndexName, "by-status");
  assert.equal(body.ExpressionAttributeNames["#pk"], "tenant");
  assert.deepEqual(body.ExpressionAttributeValues[":pk"], { S: "customer" });
  await assert.rejects(run("items.query", { consistentRead: true }, {}, [], indexOptions), {
    code: "invalid-input",
  });
});
test("mismatched partitions, binary projection, raw expressions and throttling fail explicitly", async () => {
  await assert.rejects(
    run(
      "items.query",
      {},
      { Items: [{ ...row, tenant: { S: "other" } }], Count: 1, ScannedCount: 1 },
    ),
    { code: "aws-dynamodb-invalid-response" },
  );
  await assert.rejects(
    run("items.get", { sortKey: "x" }, { Item: { ...row, amount: { B: "AA==" } } }),
    { code: "aws-dynamodb-invalid-response" },
  );
  assert.equal(
    op("items.query").input.safeParse({ KeyConditionExpression: "anything" }).success,
    false,
  );
  assert.equal(
    op("items.query").options.safeParse({ ...options, tableName: "arn:aws:dynamodb:other" })
      .success,
    false,
  );
  await assert.rejects(
    run(
      "items.query",
      {},
      { __type: "aws#ProvisionedThroughputExceededException", message: "private" },
      [],
      options,
      400,
    ),
    { code: "aws-dynamodb-rate-limited", upstreamStatus: 400 },
  );
  await assert.rejects(
    run("items.query", {}, "ignored", [], options, 429, [["Retry-After", "8"]]),
    { code: "aws-dynamodb-rate-limited", retryAfterSeconds: 8 },
  );
});
