import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { awsredshiftdataProvider as provider } from "../src/extensions/aws-redshift-data/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const id = "00000000-0000-0000-0000-000000000001";
const options = {
  region: "us-east-1",
  target: { kind: "workgroup", name: "reporting" },
  database: "analytics",
  schema: "reporting",
  statementIds: [id],
  maxRows: 10,
  maxColumns: 10,
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
  override: unknown = options,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(override),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
const statement = {
  Id: id,
  Database: "analytics",
  WorkgroupName: "reporting",
  Status: "FINISHED",
  HasResultSet: true,
  ResultFormat: "JSON",
  QueryString: "omit-this",
  QueryParameters: [{ value: "omit-this" }],
  SecretArn: "omit-this",
};
const result = {
  ColumnMetadata: [
    { name: "amount", typeName: "numeric", schemaName: "reporting", columnDefault: "omit-this" },
    { label: "computed", typeName: "int8", schemaName: "" },
  ],
  Records: [[{ stringValue: "12345678901234567890.1234" }, { longValue: 2 }]],
  TotalNumRows: 1,
};
test("Redshift templates/discovery and fixed database/schema metadata transport do not execute SQL", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/aws-redshift-data.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.service, "redshift-data");
  const p = await call(0, [
    {
      Tables: [
        { name: "reporting", schema: "reporting", type: "TABLE" },
        { name: "other", schema: "other" },
      ],
      NextToken: "opaque",
    },
  ]);
  assert.equal((p.output.tables as unknown[]).length, 1);
  const sent = JSON.parse(p.requests[0]!.body as string);
  assert.equal(sent.WorkgroupName, "reporting");
  assert.equal(sent.Database, "analytics");
  assert.equal(sent.SchemaPattern, "reporting");
  assert.equal(p.requests[0]!.host, "https://redshift-data.us-east-1.amazonaws.com");
  assert.ok(
    p.requests[0]!.headers?.some(
      ([k, v]) => k === "x-amz-target" && v === "RedshiftData.ListTables",
    ),
  );
  const columns = await call(1, [
    { TableName: "reporting", ColumnList: [result.ColumnMetadata[0]] },
  ]);
  assert.ok(!JSON.stringify(columns.output).includes("omit-this"));
  const cluster = await call(0, [{ Tables: [] }], undefined, 200, {
    ...options,
    target: { kind: "cluster", name: "cluster", dbUser: "reporter" },
  });
  assert.equal(JSON.parse(cluster.requests[0]!.body as string).DbUser, "reporter");
  assert.ok(provider.operations.every((o) => !o.name.toLowerCase().includes("execute")));
});
test("Redshift result reads preflight identity on every page and retain typed decimal/expression/null/blob cells", async () => {
  const p = await call(3, [statement, result]);
  assert.equal(p.requests.length, 2);
  assert.ok(
    p.requests[0]!.headers?.some(
      ([k, v]) => k === "x-amz-target" && v === "RedshiftData.DescribeStatement",
    ),
  );
  assert.ok(
    p.requests[1]!.headers?.some(
      ([k, v]) => k === "x-amz-target" && v === "RedshiftData.GetStatementResult",
    ),
  );
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const r = p.output.result as {
    rows: { kind: string; value?: unknown }[][];
    schemaProvenance: string;
  };
  assert.equal(r.rows[0]![0]!.value, "12345678901234567890.1234");
  assert.equal(r.schemaProvenance, "partial");
  for (const wire of [
    { isNull: true },
    { booleanValue: false },
    { doubleValue: 1.25 },
    { blobValue: "AQI=" },
  ]) {
    const v = await call(3, [
      statement,
      { ColumnMetadata: [{ schemaName: "reporting" }], Records: [[wire]] },
    ]);
    assert.ok(v.output.result);
  }
  const page = await call(3, [statement, { ...result, NextToken: "next" }], {
    statementId: id,
    nextToken: "prior",
  });
  assert.deepEqual(JSON.parse(page.requests[1]!.body as string), { Id: id, NextToken: "prior" });
});
test("Redshift pending/failed/no-result/CSV outcomes preserve confirmed identity without fetching data", async () => {
  for (const [changes, availability] of [
    [{ Status: "STARTED" }, "pending"],
    [{ Status: "FAILED", Error: "omit-this" }, "failed"],
    [{ HasResultSet: false }, "no-result-set"],
    [{ HasResultSet: undefined }, "unknown-result-set"],
    [{ ResultFormat: "CSV" }, "unsupported-format"],
  ] as const) {
    const p = await call(3, [{ ...statement, ...changes }]);
    assert.equal(p.requests.length, 1);
    assert.equal(p.output.availability, availability);
    assert.equal((p.output.statement as { Id: string }).Id, id);
    assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  }
});
test("Redshift rejects unapproved IDs, target/database/schema mismatch, unsafe longs, union ambiguity and throttling", async () => {
  await assert.rejects(call(2, [], { statementId: "00000000-0000-0000-0000-000000000002" }), {
    code: "invalid-input",
  });
  for (const changes of [
    { Database: "other" },
    { WorkgroupName: "other" },
    { ClusterIdentifier: "other" },
  ])
    await assert.rejects(call(3, [{ ...statement, ...changes }]), {
      code: "aws-redshift-data-scope-mismatch",
    });
  await assert.rejects(
    call(3, [
      statement,
      { ...result, ColumnMetadata: [{ schemaName: "private" }], Records: [[{ isNull: true }]] },
    ]),
    { code: "aws-redshift-data-scope-mismatch" },
  );
  for (const wire of [
    { longValue: 9007199254740992 },
    { isNull: false },
    { stringValue: "x", longValue: 1 },
  ])
    await assert.rejects(call(3, [statement, { ColumnMetadata: [{}], Records: [[wire]] }]), {
      code: "aws-redshift-data-invalid-response",
    });
  await assert.rejects(
    call(2, [{ __type: "ThrottlingException", message: "omit-this" }], undefined, 400),
    { code: "aws-redshift-data-rate-limited" },
  );
});
