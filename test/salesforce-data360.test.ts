import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import jwtTemplate from "../src/catalog/templates/salesforce-data360.json" with { type: "json" };
import staticTemplate from "../src/catalog/templates/salesforce-data360-token.json" with {
  type: "json",
};
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { salesforceData360Provider } from "../src/extensions/salesforce-data360/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const apiOrigin = "https://example.c360a.salesforce.com",
  entityName = "WeeklyReport__dlm";
const op = (name: string) =>
  salesforceData360Provider.operations.find(
    (operation) => operation.name === `salesforce-data360.${name}`,
  )!;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  extra: object = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({
        apiOrigin,
        ...(name === "entities.list" ? {} : { entityName }),
        ...extra,
      }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "5"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const response = {
  queryId: "query-1",
  rowCount: 1,
  data: [{ Department__c: "Sales", Amount__c: "12.30", Email__c: "private" }],
  metadata: {
    Department__c: { type: "VARCHAR", placeInOrder: 0, typeCode: 12 },
    Amount__c: { type: "DECIMAL", placeInOrder: 1, typeCode: 3 },
    Email__c: { type: "VARCHAR", placeInOrder: 2, typeCode: 12 },
  },
  done: false,
  nextBatchId: "batch-2",
  startTime: "2026-11-24T00:00:00Z",
  endTime: "2026-11-24T00:00:01Z",
};
const report = { columns: ["Department__c", "Amount__c"], maxRows: 100 };
test("Data360 direct and renewable presets distinguish exchanged bearer from core JWT acquisition", () => {
  loadCatalog([staticTemplate, jwtTemplate]);
  assert.deepEqual(jwtTemplate.definition.scopes, []);
  new Extensions({ providerPackages: [salesforceData360Provider] });
  assert.equal(salesforceData360Provider.operations.length, 3);
  assert.equal(staticTemplate.definition.authentication.method, "static");
  assert.equal(jwtTemplate.definition.authentication.method, "jwt_bearer");
  assert.equal(
    jwtTemplate.definition.authentication.dataCloudExchange.salesforceOrigin,
    "https://replace-tenant.my.salesforce.com",
  );
  assert.equal(
    jwtTemplate.definition.authentication.jwt.audience,
    "https://replace-tenant.my.salesforce.com",
  );
  assert.deepEqual(jwtTemplate.definition.authentication.response.mapping, {
    accessToken: ["access_token"],
    expiresIn: ["expires_in"],
  });
  for (const operation of salesforceData360Provider.operations) {
    operation.input.parse(operation.example);
    for (const value of [
      "https://evil.invalid",
      "https://example.my.salesforce.com",
      apiOrigin + "/api",
      "https://user:secret@example.c360a.salesforce.com",
      "http://example.c360a.salesforce.com",
    ])
      assert.equal(
        operation.options.safeParse({
          apiOrigin: value,
          ...(operation.name.endsWith("entities.list") ? {} : { entityName }),
          ...report,
        }).success,
        false,
      );
  }
});
test("Data360 entity discovery/field metadata use direct API without profile values or arbitrary links", async () => {
  const captures: ProviderRequest[] = [];
  const entities = await run(
    "entities.list",
    {
      entities: [
        {
          entityName,
          displayName: "Report",
          entityType: "DataModelObject",
          entityCategory: "Related",
          recordValues: "private",
        },
      ],
      done: true,
      nextBatchId: "unused",
    },
    { entityType: "DataModelObject" },
    {},
    captures,
  );
  assert.ok(!JSON.stringify(entities).includes("private"));
  assert.equal(captures[0]?.host, apiOrigin);
  assert.equal(captures[0]?.path, "/api/v1/metadataEntities?entityType=DataModelObject");
  assert.deepEqual(
    await run("entity.get", {
      metadata: [
        {
          name: entityName,
          fields: [
            { name: "Amount__c", type: "DECIMAL", keyQualifier: "", defaultValue: "private" },
          ],
          indexes: [{ url: "https://private.invalid" }],
        },
      ],
    }),
    {
      metadata: [
        { name: entityName, fields: [{ name: "Amount__c", type: "DECIMAL", keyQualifier: "" }] },
      ],
      found: true,
    },
  );
  await assert.rejects(run("entity.get", { metadata: [{ name: "Other__dlm", fields: [] }] }));
});
test("Data360 report generates vetted fixed SELECT/LIMIT and projects only bounded first-batch fields", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run("query.run-report", response, {}, report, captures)) as {
    data: object[];
    partial: boolean;
    nextBatchId: string;
    continuationSupported: boolean;
  };
  assert.deepEqual(JSON.parse(String(captures[0]?.body)), {
    sql: 'SELECT "Department__c", "Amount__c" FROM "WeeklyReport__dlm" LIMIT 100',
  });
  assert.equal(captures[0]?.path, "/api/v2/query");
  assert.equal(captures[0]?.method, "POST");
  assert.deepEqual(result.data, [{ Department__c: "Sales", Amount__c: "12.30" }]);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(result.partial, true);
  assert.equal(result.nextBatchId, "batch-2");
  assert.equal(result.continuationSupported, false);
  assert.equal(
    op("query.run-report").input.safeParse({ sql: "SELECT * FROM Other" }).success,
    false,
  );
  assert.equal(
    op("query.run-report").input.safeParse({ nextBatchId: "other-query" }).success,
    false,
  );
  assert.equal(
    op("query.run-report").options.safeParse({
      apiOrigin,
      entityName: 'Report; DELETE FROM "Other"',
      ...report,
    }).success,
    false,
  );
});
test("Data360 projection/bounds retain confirmed query identity and never pretend a partial page is complete", async () => {
  for (const body of [
    { ...response, rowCount: 2 },
    { ...response, metadata: {} },
    { ...response, data: [{ Department__c: "Sales", Amount__c: 9007199254740992 }] },
    { ...response, nextBatchId: null },
  ])
    await assert.rejects(
      run("query.run-report", body, {}, report),
      (error) =>
        error instanceof ServiceError &&
        error.confirmedResource?.id === "query-1" &&
        error.upstream === "may-have-been-sent",
    );
  const done = (await run(
    "query.run-report",
    { ...response, done: true, nextBatchId: null },
    {},
    report,
  )) as { partial: boolean };
  assert.equal(done.partial, false);
});
test("Data360 query throttles/permissions never expose raw error data or replay billable work", async () => {
  for (const status of [401, 403, 429])
    await assert.rejects(
      run("query.run-report", { message: "private" }, {}, report, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 5),
    );
});
