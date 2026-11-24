import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/openmetadata.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { openmetadataProvider } from "../src/extensions/openmetadata/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const schemaId = "11111111-1111-4111-8111-111111111111",
  tableId = "22222222-2222-4222-8222-222222222222";
const binding = {
  apiBase: "https://catalog.example.com/api/v1",
  databaseSchemaId: schemaId,
  databaseSchemaFqn: "warehouse.reporting.public",
};
const record = {
  id: tableId,
  name: "daily_metrics",
  fullyQualifiedName: "warehouse.reporting.public.daily_metrics",
  tableType: "Regular",
  version: 1.2,
  updatedAt: 1700000000000,
  databaseSchema: {
    id: schemaId,
    type: "databaseSchema",
    fullyQualifiedName: binding.databaseSchemaFqn,
  },
  columns: [{ name: "amount", dataType: "DECIMAL", precision: 20, scale: 4, ordinalPosition: 1 }],
  owners: [{ email: "private@example.com" }],
  sampleData: { rows: [["private"]] },
  profile: { rowCount: 99 },
  sourceUrl: "https://secret.invalid",
};
const op = (n: string) =>
  openmetadataProvider.operations.find((o) => o.name === `openmetadata.${n}`)!;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  requests: ProviderRequest[] = [],
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(name === "table.get" ? { ...binding, tableId } : binding),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [["retry-after", "6"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
}
test("OpenMetadata preset and schema/table operator boundaries are discoverable", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [openmetadataProvider] });
  assert.equal(openmetadataProvider.operations.length, 2);
  assert.deepEqual(template.definition.scopes, []);
  assert.equal(
    op("tables.list").options.safeParse({
      ...binding,
      apiBase: "https://catalog.example.com/api/v1?token=private",
    }).success,
    false,
  );
  assert.equal(op("tables.list").input.safeParse({ fields: "sampleData" }).success, false);
});
test("OpenMetadata table catalog wire and meaningful safe column projection", async () => {
  const requests: ProviderRequest[] = [];
  const result = (await run(
    "tables.list",
    { data: [record], paging: { total: 1 } },
    { limit: 2 },
    requests,
  )) as { data: Record<string, unknown>[]; total: number; next: null };
  assert.equal(result.total, 1);
  assert.equal(result.next, null);
  assert.equal(result.data[0]?.fullyQualifiedName, record.fullyQualifiedName);
  assert.deepEqual(result.data[0]?.columns, record.columns);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(requests[0]?.host, binding.apiBase);
  assert.equal(requests[0]?.method, "GET");
  const params = new URL(requests[0]!.path, binding.apiBase).searchParams;
  assert.equal(params.get("databaseSchema"), binding.databaseSchemaFqn);
  assert.equal(params.get("include"), "non-deleted");
  assert.equal(params.get("fields"), "columns");
  const fixed: ProviderRequest[] = [];
  await run("table.get", record, {}, fixed);
  const get = new URL(fixed[0]!.path, binding.apiBase);
  assert.equal(get.pathname, "/tables/" + tableId);
  assert.equal(get.searchParams.get("fields"), "columns");
  await run("table.get", record);
});
test("OpenMetadata native cursor preserves fixed schema/page context and rejects drift before send", async () => {
  const first = (await run(
    "tables.list",
    { data: [], paging: { total: 100, after: "opaque+next/=" } },
    { limit: 2 },
  )) as { next: Record<string, unknown> };
  const requests: ProviderRequest[] = [];
  await run(
    "tables.list",
    { data: [], paging: { total: 100 } },
    { limit: 2, cursor: first.next },
    requests,
  );
  assert.equal(
    new URL(requests[0]!.path, binding.apiBase).searchParams.get("after"),
    "opaque+next/=",
  );
  const rejected: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "tables.list",
      {},
      { limit: 2, cursor: { ...first.next, databaseSchemaFqn: "other" } },
      rejected,
    ),
  );
  assert.equal(rejected.length, 0);
  await assert.rejects(
    run(
      "tables.list",
      { data: [], paging: { total: 100, after: "opaque+next/=" } },
      { limit: 2, cursor: first.next },
    ),
  );
});
test("OpenMetadata verifies returned schema and fixed table identity, bounds and upstream errors", async () => {
  await assert.rejects(run("table.get", { ...record, id: schemaId }));
  await assert.rejects(
    run("tables.list", {
      data: [{ ...record, databaseSchema: { ...record.databaseSchema, id: tableId } }],
      paging: { total: 1 },
    }),
  );
  await assert.rejects(
    run("tables.list", { data: [record, record], paging: { total: 2 } }, { limit: 1 }),
  );
  for (const status of [403, 429]) {
    const requests: ProviderRequest[] = [];
    await assert.rejects(
      run("tables.list", { message: "private" }, {}, requests, status),
      (e: unknown) =>
        e instanceof Error &&
        "upstreamStatus" in e &&
        e.upstreamStatus === status &&
        !e.message.includes("private") &&
        (status !== 429 || ("retryAfterSeconds" in e && e.retryAfterSeconds === 6)),
    );
    assert.equal(requests.length, 1);
  }
});
