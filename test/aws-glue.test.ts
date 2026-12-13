import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema, validateDefinition } from "../src/connections/validation.ts";
import { awsglueProvider as provider } from "../src/extensions/aws-glue/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  region: "us-east-1",
  catalogId: "123456789012",
  database: "analytics",
  jobName: "reporting-job",
  qualityTable: "reporting",
};
async function call(
  n: number,
  body: unknown,
  input: unknown = provider.operations[n]!.example,
  status = 200,
  override: unknown = options,
) {
  const op = provider.operations[n]!;
  let request: ProviderRequest | undefined;
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(override),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, output: op.output.parse(out) as Record<string, unknown> };
}
const source = {
  GlueTable: {
    CatalogId: options.catalogId,
    DatabaseName: "analytics",
    TableName: "reporting",
    AdditionalOptions: { secret: "omit-this" },
  },
};
test("Glue templates/discovery and catalog/database/table pagination use real AWSGlue JSON1.1 targets", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/aws-glue.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.service, "glue");
  for (const [n, body, target] of [
    [
      0,
      {
        CatalogList: [
          { CatalogId: "123456789012:child", Name: "child", Parameters: { secret: "omit-this" } },
        ],
        NextToken: "opaque",
      },
      "GetCatalogs",
    ],
    [1, { DatabaseList: [{ Name: "analytics", LocationUri: "omit-this" }] }, "GetDatabases"],
    [
      2,
      {
        TableList: [
          { Name: "reporting", TableType: "EXTERNAL_TABLE", Parameters: { secret: "omit-this" } },
        ],
      },
      "GetTables",
    ],
  ] as const) {
    const p = await call(n, body);
    assert.equal(p.request?.host, "https://glue.us-east-1.amazonaws.com");
    assert.equal(p.request?.method, "POST");
    assert.equal(p.request?.path, "/");
    assert.ok(
      p.request?.headers?.some(([k, v]) => k === "x-amz-target" && v === `AWSGlue.${target}`),
    );
    assert.ok(!JSON.stringify(p.output).includes("omit-this"));
    const sent = JSON.parse(p.request!.body as string);
    assert.equal(sent.MaxResults, 25);
    assert.equal(sent.CatalogId ?? sent.ParentCatalogId, options.catalogId);
  }
  assert.deepEqual(
    JSON.parse((await call(2, { TableList: [] })).request!.body as string).AttributesToGet,
    ["NAME", "TABLE_TYPE"],
  );
});
test("Glue table columns and job run/quality outputs strip storage/arguments/errors/rule SQL", async () => {
  const p = await call(3, {
    Table: {
      Name: "reporting",
      DatabaseName: "analytics",
      CatalogId: options.catalogId,
      StorageDescriptor: {
        Columns: [{ Name: "amount", Type: "decimal(20,4)", Comment: "omit-this" }],
        Location: "s3://omit-this",
      },
      ViewOriginalText: "omit-this",
      Parameters: { password: "omit-this" },
    },
  });
  assert.ok(JSON.stringify(p.output).includes("decimal(20,4)"));
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const jobs = await call(4, {
    JobRuns: [
      {
        Id: "jr_fixture",
        JobName: "reporting-job",
        JobRunState: "FAILED",
        StartedOn: 1700000000,
        ExecutionTime: 12,
        Arguments: { key: "omit-this" },
        ErrorMessage: "omit-this",
        ExecutionRoleSessionPolicy: "omit-this",
      },
    ],
  });
  assert.ok(JSON.stringify(jobs.output).includes("FAILED"));
  assert.ok(!JSON.stringify(jobs.output).includes("omit-this"));
  const list = await call(5, { Results: [{ ResultId: "dq_fixture", DataSource: source }] });
  assert.deepEqual(JSON.parse(list.request!.body as string).Filter.DataSource, {
    GlueTable: { CatalogId: options.catalogId, DatabaseName: "analytics", TableName: "reporting" },
  });
  const score = await call(
    6,
    {
      ResultId: "dq_fixture",
      DataSource: source,
      Score: 0.75,
      RuleResults: [
        {
          Name: "completeness",
          Result: "FAIL",
          EvaluatedRule: "omit-this",
          EvaluationMessage: "omit-this",
        },
      ],
    },
    { resultId: "dq_fixture" },
  );
  assert.equal(score.output.Score, 0.75);
  assert.ok(!JSON.stringify(score.output).includes("omit-this"));
});
test("Glue scope and repeated cursor checks reject rather than returning unrelated or partial success", async () => {
  await assert.rejects(call(3, { Table: { Name: "reporting", DatabaseName: "other" } }), {
    code: "aws-glue-scope-mismatch",
  });
  await assert.rejects(
    call(4, { JobRuns: [{ Id: "j", JobName: "other", JobRunState: "RUNNING" }] }),
    { code: "aws-glue-scope-mismatch" },
  );
  await assert.rejects(
    call(5, {
      Results: [
        {
          ResultId: "x",
          DataSource: { GlueTable: { DatabaseName: "other", TableName: "reporting" } },
        },
      ],
    }),
    { code: "aws-glue-scope-mismatch" },
  );
  await assert.rejects(
    call(0, { CatalogList: [], NextToken: "same" }, { limit: 25, nextToken: "same" }),
    { code: "aws-glue-invalid-response" },
  );
  await assert.rejects(
    call(1, { __type: "ThrottlingException", message: "omit-this" }, undefined, 400),
    { code: "aws-glue-rate-limited" },
  );
  await assert.rejects(call(1, {}, undefined, 403), { code: "aws-glue-http-error" });
});

test("Glue by-ID detail requires confirmed catalog identity", async () => {
  for (const CatalogId of [undefined, "999999999999"])
    await assert.rejects(
      call(
        6,
        {
          ResultId: "dq_fixture",
          DataSource: {
            GlueTable: { CatalogId, DatabaseName: "analytics", TableName: "reporting" },
          },
        },
        { resultId: "dq_fixture" },
      ),
      { code: "aws-glue-scope-mismatch" },
    );
});

test("Glue binding contracts require job and quality settings only for their dependent operations", async () => {
  const registry = new Extensions({ providerPackages: [provider] });
  const template = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/aws-glue.json", import.meta.url), "utf8"),
  );
  const checked = validateDefinition(
    { ...template.definition, id: "aws-glue" },
    { siteIds: new Set() },
  );
  assert.deepEqual(checked.errors, []);
  assert.ok(checked.definition);
  const definition = checked.definition;
  const minimal = {
    region: options.region,
    catalogId: options.catalogId,
    database: options.database,
  };
  for (const [index, key, value] of [
    [4, "jobName", options.jobName],
    [5, "qualityTable", options.qualityTable],
    [6, "qualityTable", options.qualityTable],
  ] as const) {
    const operation = provider.operations[index]!;
    const contract = registry.operationContract(provider.id, operation.name)!;
    assert.ok((contract.options.required as string[]).includes(key));
    const otherSetting =
      key === "jobName" ? { qualityTable: options.qualityTable } : { jobName: options.jobName };
    for (const incomplete of [minimal, { ...minimal, ...otherSetting }]) {
      const binding = { enabled: true, contractMajor: 1, options: incomplete };
      const validation = registry.validateBindings({
        ...definition,
        operations: { [operation.name]: binding },
      });
      assert.ok(validation.errors.some((e) => e.path.endsWith(`.options.${key}`)));
      const resolved = registry.resolve(operation.name, binding, definition);
      assert.equal(resolved.ready, false);
      assert.equal(resolved.ready ? undefined : resolved.reason, "operation-options-invalid");
    }
    const binding = { enabled: true, contractMajor: 1, options: { ...minimal, [key]: value } };
    assert.deepEqual(
      registry.validateBindings({
        ...definition,
        operations: { [operation.name]: binding },
      }).errors,
      [],
    );
    const resolved = registry.resolve(operation.name, binding, definition);
    assert.ok(resolved.ready);
    const body =
      index === 4
        ? { JobRuns: [] }
        : index === 5
          ? { Results: [] }
          : {
              ResultId: "operator-selected-result-id",
              DataSource: source,
            };
    let sent: Record<string, unknown> | undefined;
    operation.output.parse(
      await operation.run({
        input: operation.input.parse(operation.example),
        options: resolved.options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            sent = JSON.parse(request.body as string);
            return { status: 200, headers: [], body: Readable.from([JSON.stringify(body)]) };
          },
        },
      }),
    );
    assert.ok(sent);
    if (index === 4) assert.equal(sent.JobName, options.jobName);
    if (index === 5)
      assert.deepEqual(sent.Filter, {
        DataSource: {
          GlueTable: {
            CatalogId: options.catalogId,
            DatabaseName: options.database,
            TableName: options.qualityTable,
          },
        },
      });
  }
  for (const [index, body] of [
    [0, { CatalogList: [] }],
    [1, { DatabaseList: [] }],
    [2, { TableList: [] }],
    [3, { Table: { Name: "reporting" } }],
  ] as const) {
    const operation = provider.operations[index]!;
    const binding = { enabled: true, contractMajor: 1, options: minimal };
    assert.deepEqual(
      registry.validateBindings({
        ...definition,
        operations: { [operation.name]: binding },
      }).errors,
      [],
    );
    assert.ok(registry.resolve(operation.name, binding, definition).ready);
    assert.ok((await call(index, body, undefined, 200, minimal)).request);
  }
});
