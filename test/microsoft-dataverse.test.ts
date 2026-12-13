import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/microsoft-dataverse.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { microsoftDataverseProvider } from "../src/extensions/microsoft-dataverse/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const environmentOrigin = "https://example.crm4.dynamics.com",
  id = "11111111-1111-4111-8111-111111111111";
const rowOptions = {
  environmentOrigin,
  entitySetName: "new_reportfacts",
  primaryId: "new_reportfactid",
  columns: [
    { name: "new_reportfactid", kind: "string" },
    { name: "new_revenue", kind: "decimal" },
    { name: "new_count", kind: "integer" },
    { name: "new_active", kind: "boolean" },
  ],
  pageSize: 2,
};
const op = (name: string) =>
  microsoftDataverseProvider.operations.find(
    (operation) => operation.name === `microsoft-dataverse.${name}`,
  )!;
async function run(
  name: string,
  body: unknown,
  options: unknown = { environmentOrigin },
  input: unknown = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "5"]],
            body: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Dataverse four contracts discover exact environment/report bindings and application grant", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [microsoftDataverseProvider] });
  assert.equal(microsoftDataverseProvider.operations.length, 4);
  assert.equal(template.definition.authentication.method, "client_credentials");
  assert.deepEqual(template.definition.scopes, ["https://replace-org.crm.dynamics.com/.default"]);
  assert.equal(
    op("rows.list").options.safeParse({ ...rowOptions, entitySetName: "contacts" }).success,
    false,
  );
  assert.equal(op("rows.list").input.safeParse({ filter: "salary gt 0" }).success, false);
  assert.equal(
    op("rows.list").options.safeParse({ ...rowOptions, environmentOrigin: "https://evil.invalid" })
      .success,
    false,
  );
});
test("Dataverse metadata selects only bounded table/column schema without record content", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "tables.list",
      {
        value: [
          {
            MetadataId: id,
            LogicalName: "new_reportfact",
            EntitySetName: "new_reportfacts",
            PrimaryIdAttribute: "new_reportfactid",
            IsCustomEntity: true,
            private: "secret",
          },
        ],
      },
      undefined,
      {},
      captures,
    ),
    {
      value: [
        {
          MetadataId: id,
          LogicalName: "new_reportfact",
          EntitySetName: "new_reportfacts",
          PrimaryIdAttribute: "new_reportfactid",
          IsCustomEntity: true,
        },
      ],
    },
  );
  assert.equal(captures[0]?.host, environmentOrigin + "/api/data/v9.2");
  await run(
    "columns.list",
    {
      value: [
        {
          MetadataId: id,
          LogicalName: "new_revenue",
          AttributeType: "Decimal",
          IsValidForRead: true,
        },
      ],
    },
    { environmentOrigin, logicalName: "new_reportfact" },
  );
});
test("Dataverse numeric source lexemes retain exact decimals/Int64 and project only typed custom report fields", async () => {
  const captures: ProviderRequest[] = [];
  const raw = `{"value":[{"new_reportfactid":"${id}","new_revenue":1234567890123456789.1234500,"new_count":9007199254740993,"new_active":true,"fullname":"private","emailaddress1":"private"}]}`;
  const result = await run("rows.list", raw, rowOptions, {}, captures);
  assert.deepEqual(result, {
    value: [
      {
        new_reportfactid: id,
        new_revenue: "1234567890123456789.1234500",
        new_count: "9007199254740993",
        new_active: true,
      },
    ],
    next: null,
  });
  assert.ok(
    captures[0]?.headers?.some(
      ([key, value]) => key === "prefer" && value === "odata.maxpagesize=2",
    ),
  );
  assert.ok(!captures[0]?.path.includes("$skip="));
});
test("Dataverse string columns reject numeric tokens while preserving native scalars and numeric precision", async () => {
  const options = {
    ...rowOptions,
    columns: [...rowOptions.columns, { name: "new_label", kind: "string" }],
  };
  const raw = (label: string, active = "true") =>
    `{"value":[{"new_reportfactid":"${id}","new_revenue":1.2500,"new_count":9007199254740993,"new_active":${active},"new_label":${label},"unselected":42}]}`;
  for (const label of ["42", "true", "{}", "[]"])
    await assert.rejects(run("rows.list", raw(label), options), {
      code: "dataverse-invalid-response",
    });
  for (const label of ["42", "1.2500", null]) {
    const result = await run("rows.list", raw(JSON.stringify(label)), options);
    assert.deepEqual(result, {
      value: [
        {
          new_reportfactid: id,
          new_revenue: "1.2500",
          new_count: "9007199254740993",
          new_active: true,
          new_label: label,
        },
      ],
      next: null,
    });
  }
  for (const active of [false, null])
    assert.deepEqual(await run("rows.list", raw('"42"', JSON.stringify(active)), options), {
      value: [
        {
          new_reportfactid: id,
          new_revenue: "1.2500",
          new_count: "9007199254740993",
          new_active: active,
          new_label: "42",
        },
      ],
      next: null,
    });
  for (const active of ['"true"', "1", "0"])
    await assert.rejects(run("rows.list", raw('"42"', active), options), {
      code: "dataverse-invalid-response",
    });
});
test("Dataverse fixed aggregate preserves decimal precision and rejects unsupported caller apply", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "rows.aggregate",
      '{"value":[{"report_result":1234567890123456789.1200}]}',
      { environmentOrigin, entitySetName: "new_reportfacts", column: "new_revenue", method: "sum" },
      {},
      captures,
    ),
    { column: "new_revenue", method: "sum", result: "1234567890123456789.1200" },
  );
  assert.equal(
    new URL(captures[0]!.path, environmentOrigin).searchParams.get("$apply"),
    "aggregate(new_revenue with sum as report_result)",
  );
  assert.equal(op("rows.aggregate").input.safeParse({ fetchXml: "<fetch/>" }).success, false);
});
test("Dataverse preserves original next token bytes and rejects changed query/table, oversized pages and rates", async () => {
  const query = new URLSearchParams({
    $select: rowOptions.columns.map((c) => c.name).join(","),
    $orderby: "new_reportfactid asc",
  });
  const next = `${environmentOrigin}/api/data/v9.2/new_reportfacts?${query}&$skiptoken=%3Ccookie%20page%3D%222%22%2F%3E`;
  assert.equal(
    (
      (await run("rows.list", { value: [], "@odata.nextLink": next }, rowOptions)) as {
        next: string;
      }
    ).next,
    next,
  );
  const captures: ProviderRequest[] = [];
  await run("rows.list", { value: [] }, rowOptions, { cursor: next }, captures);
  assert.ok(captures[0]?.path.endsWith("$skiptoken=%3Ccookie%20page%3D%222%22%2F%3E"));
  for (const cursor of [
    next.replace("example.crm4.dynamics.com", "evil.invalid"),
    next.replace("new_reportfacts?", "contacts?"),
    next + "&$expand=contact",
  ])
    await assert.rejects(run("rows.list", { value: [] }, rowOptions, { cursor }));
  for (const status of [403, 429])
    await assert.rejects(
      run("rows.list", { error: { message: "private" } }, rowOptions, {}, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 5),
    );
});

test("Dataverse rows accept native GUID keys while rejecting malformed or absent identifiers", async () => {
  for (const key of [
    "49b0be2e-d01c-ed11-b83e-000d3a572421",
    "00000000-0000-0000-0000-000000000001",
    id,
  ]) {
    const row = { new_reportfactid: key, new_revenue: "10.25", new_count: "2", new_active: true };
    assert.deepEqual(await run("rows.list", { value: [row] }, rowOptions), {
      value: [row],
      next: null,
    });
  }
  for (const key of ["not-a-guid", "49b0be2e-d01c-ed11-b83e-000d3a57242z", null, undefined]) {
    await assert.rejects(
      run(
        "rows.list",
        {
          value: [
            { new_reportfactid: key, new_revenue: "10.25", new_count: "2", new_active: true },
          ],
        },
        rowOptions,
      ),
      (error) => error instanceof ServiceError && error.code === "dataverse-invalid-response",
    );
  }
});
