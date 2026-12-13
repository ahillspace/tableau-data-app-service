import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const apiHost = (region: string) => `https://dynamodb.${region}.amazonaws.com`;

const region = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
]);
const attribute = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !/[\r\n\0]/.test(s));
const key = z.strictObject({ name: attribute, value: z.string().min(1).max(2048) });
const optionalKey = z.strictObject({ name: attribute });
const options = z
  .strictObject({
    region,
    tableName: z
      .string()
      .min(3)
      .max(255)
      .regex(/^[A-Za-z0-9_.-]+$/),
    partitionKey: key,
    sortKey: optionalKey.optional(),
    index: z
      .strictObject({
        name: z
          .string()
          .min(3)
          .max(255)
          .regex(/^[A-Za-z0-9_.-]+$/),
        partitionKey: key,
        sortKey: optionalKey.optional(),
      })
      .optional(),
    projection: z.array(attribute).min(1).max(100),
  })
  .refine((o) => {
    const names = [
      o.partitionKey.name,
      ...(o.sortKey ? [o.sortKey.name] : []),
      ...(o.index
        ? [o.index.partitionKey.name, ...(o.index.sortKey ? [o.index.sortKey.name] : [])]
        : []),
    ];
    return (
      new Set(o.projection).size === o.projection.length &&
      names.every((n) => o.projection.includes(n)) &&
      o.partitionKey.name !== o.sortKey?.name &&
      (!o.index ||
        (o.index.partitionKey.name !== o.index.sortKey?.name &&
          o.index.partitionKey.name === o.partitionKey.name &&
          o.index.partitionKey.value === o.partitionKey.value))
    );
  }, "Projection must include all keys; an index must retain the same fixed partition");
type Value =
  | { S: string }
  | { N: string }
  | { BOOL: boolean }
  | { NULL: true }
  | { SS: string[] }
  | { NS: string[] }
  | { M: Record<string, Value> }
  | { L: Value[] };
const numeric = z
  .string()
  .max(4096)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/);
const value: z.ZodType<Value> = z.lazy(() =>
  z.union([
    z.strictObject({ S: z.string() }),
    z.strictObject({ N: numeric }),
    z.strictObject({ BOOL: z.boolean() }),
    z.strictObject({ NULL: z.literal(true) }),
    z.strictObject({ SS: z.array(z.string()).min(1) }),
    z.strictObject({ NS: z.array(numeric).min(1) }),
    z.strictObject({ M: z.record(z.string(), value) }),
    z.strictObject({ L: z.array(value) }),
  ]),
);
const item = z.record(z.string(), value);
const cursor = z.record(z.string(), z.strictObject({ S: z.string().min(1).max(2048) }));
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const capacity = z.object({
  TableName: z.string().optional(),
  CapacityUnits: z.number().optional(),
  ReadCapacityUnits: z.number().optional(),
});
const table = z.object({
  TableName: z.string(),
  TableStatus: z.string().optional(),
  ItemCount: count.optional(),
  TableSizeBytes: count.optional(),
  CreationDateTime: z.number().optional(),
  KeySchema: z.array(z.object({ AttributeName: z.string(), KeyType: z.string() })).optional(),
  AttributeDefinitions: z
    .array(z.object({ AttributeName: z.string(), AttributeType: z.string() }))
    .optional(),
  GlobalSecondaryIndexes: z
    .array(
      z.object({
        IndexName: z.string(),
        IndexStatus: z.string().optional(),
        ItemCount: count.optional(),
        IndexSizeBytes: count.optional(),
      }),
    )
    .optional(),
  LocalSecondaryIndexes: z
    .array(
      z.object({
        IndexName: z.string(),
        ItemCount: count.optional(),
        IndexSizeBytes: count.optional(),
      }),
    )
    .optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "aws-dynamodb-invalid-response",
    "DynamoDB returned an unexpected reporting response",
    { upstream: "may-have-been-sent" },
  );
}
function bad(message: string) {
  return new ServiceError(400, "invalid-input", message, { upstream: "not-sent" });
}
async function request(context: ProviderContext, region: string, action: string, body: unknown) {
  const response = await context.upstream.request({
    host: apiHost(region),
    path: "/",
    method: "POST",
    headers: [
      ["content-type", "application/x-amz-json-1.0"],
      ["x-amz-target", `DynamoDB_20120810.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (response.status === 429) return readProviderJson(response, "AWS-DynamoDB");
  if (response.status < 200 || response.status >= 300) {
    const parsed = z
      .object({ __type: z.string().optional() })
      .safeParse(await readProviderJsonBody(response, "AWS-DynamoDB"));
    const type = parsed.success ? parsed.data.__type?.split("#").at(-1) : undefined;
    const throttled = [
      "ProvisionedThroughputExceededException",
      "RequestLimitExceeded",
      "ThrottlingException",
    ].includes(type ?? "");
    throw new ServiceError(
      throttled ? 429 : 502,
      throttled ? "aws-dynamodb-rate-limited" : "aws-dynamodb-http-error",
      throttled
        ? "DynamoDB throttled the read; it was not retried"
        : "DynamoDB rejected the reporting read",
      { upstream: "may-have-been-sent", upstreamStatus: response.status },
    );
  }
  return readProviderJson(response, "AWS-DynamoDB");
}
function projection(o: z.output<typeof options>) {
  return {
    ProjectionExpression: o.projection.map((_, i) => `#p${i}`).join(", "),
    ExpressionAttributeNames: Object.fromEntries(o.projection.map((name, i) => [`#p${i}`, name])),
  };
}
function projected(raw: unknown, o: z.output<typeof options>, query = false) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const entries = o.projection
    .filter((k) => Object.hasOwn(raw, k))
    .map((k) => [k, (raw as Record<string, unknown>)[k]]);
  const selected = Object.fromEntries(entries);
  const pending: { value: unknown; depth: number }[] = [{ value: selected, depth: 0 }];
  while (pending.length) {
    const next = pending.pop()!;
    if (next.depth > 64) throw invalid();
    if (next.value && typeof next.value === "object")
      for (const child of Object.values(next.value))
        pending.push({ value: child, depth: next.depth + 1 });
  }
  const parsed = item.safeParse(selected);
  if (!parsed.success) throw invalid();
  const pk = query ? (o.index?.partitionKey ?? o.partitionKey) : o.partitionKey;
  const actual = parsed.data[pk.name];
  if (!actual || !("S" in actual) || actual.S !== pk.value) throw invalid();
  return parsed.data;
}
function checkedCursor(raw: unknown, o: z.output<typeof options>, sent: boolean) {
  const parsed = cursor.safeParse(raw);
  const keys = new Set([
    o.partitionKey.name,
    ...(o.sortKey ? [o.sortKey.name] : []),
    ...(o.index
      ? [o.index.partitionKey.name, ...(o.index.sortKey ? [o.index.sortKey.name] : [])]
      : []),
  ]);
  const pk = o.index?.partitionKey ?? o.partitionKey;
  if (
    !parsed.success ||
    Object.keys(parsed.data).length !== keys.size ||
    Object.keys(parsed.data).some((k) => !keys.has(k)) ||
    parsed.data[pk.name]?.S !== pk.value
  ) {
    if (sent) throw invalid();
    throw bad("Expected a continuation key for the configured partition and key schema");
  }
  return parsed.data;
}
const requirements = {
  awsJsonService: "dynamodb" as const,
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  connection: true,
};
const errors = [
  "aws-dynamodb-http-error",
  "aws-dynamodb-rate-limited",
  "aws-dynamodb-invalid-response",
  "aws-dynamodb-response-too-large",
];
const sortCondition = z
  .strictObject({
    operator: z.enum(["EQ", "LT", "LE", "GT", "GE", "BETWEEN", "BEGINS_WITH"]),
    value: z.string().min(1).max(1024),
    upper: z.string().min(1).max(1024).optional(),
  })
  .refine((s) => (s.operator === "BETWEEN") === Boolean(s.upper), "BETWEEN alone requires upper");
export const dynamodbProvider: ProviderPackage = {
  id: "aws-dynamodb",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "aws-dynamodb.table.get",
      contractMajor: 1,
      description: "Read selected metadata for the fixed DynamoDB table",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({}),
      output: z.object({ Table: table }),
      example: {},
      errors,
      async run(c) {
        const parsed = z
          .object({ Table: table })
          .safeParse(
            await request(c, c.options.region, "DescribeTable", { TableName: c.options.tableName }),
          );
        if (!parsed.success || parsed.data.Table.TableName !== c.options.tableName) throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "aws-dynamodb.items.get",
      contractMajor: 1,
      description:
        "Read one projected item in the fixed table partition, with an explicit string sort key when configured",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({
        sortKey: z.string().min(1).max(1024).optional(),
        consistentRead: z.boolean().default(false),
      }),
      output: z.object({
        Item: item.optional(),
        found: z.boolean(),
        ConsumedCapacity: capacity.optional(),
      }),
      example: {},
      errors,
      async run(c) {
        if (Boolean(c.options.sortKey) !== (c.input.sortKey !== undefined))
          throw bad("Supply exactly the configured table sort key");
        const Key: Record<string, { S: string }> = {
          [c.options.partitionKey.name]: { S: c.options.partitionKey.value },
        };
        if (c.options.sortKey && c.input.sortKey)
          Key[c.options.sortKey.name] = { S: c.input.sortKey };
        const raw = await request(c, c.options.region, "GetItem", {
          TableName: c.options.tableName,
          Key,
          ...projection(c.options),
          ConsistentRead: c.input.consistentRead,
          ReturnConsumedCapacity: "TOTAL",
        });
        const envelope = z
          .object({ Item: z.unknown().optional(), ConsumedCapacity: capacity.optional() })
          .safeParse(raw);
        if (!envelope.success) throw invalid();
        return {
          ...(envelope.data.Item === undefined
            ? {}
            : { Item: projected(envelope.data.Item, c.options) }),
          found: envelope.data.Item !== undefined,
          ...(envelope.data.ConsumedCapacity
            ? { ConsumedCapacity: envelope.data.ConsumedCapacity }
            : {}),
        };
      },
    }),
    defineOperation({
      name: "aws-dynamodb.items.query",
      contractMajor: 1,
      description:
        "Read one projected page from a fixed table/index partition with a typed optional string sort condition",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z.strictObject({
        limit: z.number().int().min(1).max(1000).default(100),
        lastEvaluatedKey: cursor.optional(),
        sort: sortCondition.optional(),
        scanIndexForward: z.boolean().default(true),
        consistentRead: z.boolean().default(false),
      }),
      output: z.object({
        Items: z.array(item),
        Count: count,
        ScannedCount: count,
        LastEvaluatedKey: cursor.optional(),
        ConsumedCapacity: capacity.optional(),
      }),
      example: { limit: 100 },
      errors,
      async run(c) {
        const pk = c.options.index?.partitionKey ?? c.options.partitionKey,
          sk = c.options.index ? c.options.index.sortKey : c.options.sortKey;
        if (c.input.sort && !sk) throw bad("No sort key is configured for this query");
        if (c.options.index && c.input.consistentRead)
          throw bad("Index reporting uses eventual consistency");
        const p = projection(c.options);
        const names: Record<string, string> = { ...p.ExpressionAttributeNames, "#pk": pk.name };
        const values: Record<string, { S: string }> = { ":pk": { S: pk.value } };
        let condition = "#pk = :pk";
        if (c.input.sort && sk) {
          names["#sk"] = sk.name;
          values[":sk"] = { S: c.input.sort.value };
          const s = c.input.sort;
          if (s.operator === "BETWEEN") {
            values[":upper"] = { S: s.upper! };
            condition += " AND #sk BETWEEN :sk AND :upper";
          } else if (s.operator === "BEGINS_WITH") condition += " AND begins_with(#sk, :sk)";
          else
            condition += ` AND #sk ${{ EQ: "=", LT: "<", LE: "<=", GT: ">", GE: ">=" }[s.operator]} :sk`;
        }
        const raw = await request(c, c.options.region, "Query", {
          TableName: c.options.tableName,
          ...(c.options.index ? { IndexName: c.options.index.name } : {}),
          ProjectionExpression: p.ProjectionExpression,
          Select: "SPECIFIC_ATTRIBUTES",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          KeyConditionExpression: condition,
          Limit: c.input.limit,
          ScanIndexForward: c.input.scanIndexForward,
          ConsistentRead: c.input.consistentRead,
          ReturnConsumedCapacity: "TOTAL",
          ...(c.input.lastEvaluatedKey
            ? { ExclusiveStartKey: checkedCursor(c.input.lastEvaluatedKey, c.options, false) }
            : {}),
        });
        const parsed = z
          .object({
            Items: z.array(z.unknown()),
            Count: count,
            ScannedCount: count,
            LastEvaluatedKey: cursor.optional(),
            ConsumedCapacity: capacity.optional(),
          })
          .safeParse(raw);
        if (!parsed.success) throw invalid();
        const last =
          parsed.data.LastEvaluatedKey && Object.keys(parsed.data.LastEvaluatedKey).length
            ? checkedCursor(parsed.data.LastEvaluatedKey, c.options, true)
            : undefined;
        if (last && Object.keys(last).every((k) => last[k]?.S === c.input.lastEvaluatedKey?.[k]?.S))
          throw invalid();
        return {
          Items: parsed.data.Items.map((v) => projected(v, c.options, true)),
          Count: parsed.data.Count,
          ScannedCount: parsed.data.ScannedCount,
          ...(last ? { LastEvaluatedKey: last } : {}),
          ...(parsed.data.ConsumedCapacity
            ? { ConsumedCapacity: parsed.data.ConsumedCapacity }
            : {}),
        };
      },
    }),
  ],
};
