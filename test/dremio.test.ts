import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { dremioProvider } from "../src/extensions/dremio/operations.ts";
import { buildWarehouseSelect, warehouseReport } from "../src/extensions/warehouse-reporting.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/dremio-access-token.json", import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [dremioProvider] });
const options = {
  apiBase: "https://tenant.invalid/api/v3",
  reports: [
    { id: "report", relation: ["business", "sales"], columns: ["region", "total"], maxRows: 1000 },
  ],
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const page = {
  rowCount: 101,
  schema: [
    { name: "region", type: { name: "VARCHAR" } },
    { name: "total", type: { name: "DOUBLE" } },
  ],
  rows: [{ region: "West", total: 10 }],
};
for (const descriptor of dremioProvider.operations)
  test(`${descriptor.name} registered SQL lifecycle wire`, async () => {
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options },
      definition,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    let calls = 0;
    const value = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(
            destination(definition, req.path, req.host).url.origin,
            "https://tenant.invalid",
          );
          if (req.path === "/sql") {
            assert.deepEqual(JSON.parse(req.body as string), {
              sql: 'SELECT "region", "total" FROM "business"."sales" LIMIT 1000',
            });
            return response({ id: "job123" });
          }
          if (req.path.includes("/results")) return response(page);
          return response({ jobState: "COMPLETED", rowCount: 101, errorMessage: "private" });
        },
      },
    });
    op.output.parse(value);
    assert.ok(!JSON.stringify(value).includes("private"));
    assert.equal(calls, descriptor.name.endsWith("results") ? 2 : 1);
  });
const op = dremioProvider.operations[2]!;
const run = (b: unknown, status = 200, offset = 0) =>
  op.run({
    input: op.input.parse({ reportId: "report", jobId: "job123", offset }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        return req.path.includes("/results")
          ? response(b, status)
          : response({ jobState: "COMPLETED", rowCount: 101 });
      },
    },
  });
test("named scalar equality binding is one generated SELECT", () => {
  const spec = warehouseReport.parse({
    ...options.reports[0],
    parameters: [{ name: "region", column: "region", type: "string" }],
  });
  assert.equal(
    buildWarehouseSelect(spec, { region: "x'; DELETE" }),
    'SELECT "region", "total" FROM "business"."sales" WHERE "region" = \'x\'\'; DELETE\' LIMIT 1000',
  );
  assert.throws(() => buildWarehouseSelect(spec, { region: 1 }));
  assert.throws(() => buildWarehouseSelect(spec, { region: "x", extra: "y" }));
  assert.equal(warehouseReport.safeParse({ ...spec, relation: ["sales; DROP"] }).success, false);
});
test("pending/failed/cancelled are not empty complete reports", async () => {
  for (const [state, outcome] of [
    ["RUNNING", "pending"],
    ["FAILED", "failed"],
    ["CANCELED", "cancelled"],
  ] as const) {
    let calls = 0;
    const value = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({ jobState: state, errorMessage: "secret" });
        },
      },
    });
    assert.equal((op.output.parse(value) as { outcome: string }).outcome, outcome);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(value).includes("secret"));
  }
});
test("result failures retain confirmed job and do not replay", async () => {
  for (const body of [
    { ...page, schema: [{ name: "secret", type: { name: "VARCHAR" } }] },
    { ...page, rows: [{ region: "x", total: 9007199254740992 }] },
    {},
  ])
    await assert.rejects(
      () => run(body),
      (e: unknown) => {
        assert.equal((e as { confirmedResource?: { id: string } }).confirmedResource?.id, "job123");
        return true;
      },
    );
  await assert.rejects(() => run({}, 429));
});

test("result cardinality rejects premature exhaustion and rows beyond the reported end", async () => {
  for (const [body, offset] of [
    [{ ...page, rows: [] }, 0],
    [{ ...page, rowCount: 0 }, 0],
    [{ ...page, rowCount: 10 }, 10],
    [{ ...page, rows: [page.rows[0], page.rows[0]], rowCount: 10 }, 9],
  ] as const)
    await assert.rejects(run(body, 200, offset), {
      code: "dremio-invalid-results",
      confirmedResource: { kind: "dremio-job", id: "job123" },
    });
  for (const [body, offset, nextOffset] of [
    [{ ...page, rowCount: 0, rows: [] }, 0, null],
    [{ ...page, rowCount: 10, rows: [] }, 10, null],
    [{ ...page, rowCount: 10, rows: [] }, 11, null],
    [{ ...page, rowCount: 10 }, 9, null],
    [{ ...page, rowCount: 10 }, 8, 9],
  ] as const) {
    const result = await run(body, 200, offset);
    assert.equal((result as { nextOffset: number | null }).nextOffset, nextOffset);
  }
});
