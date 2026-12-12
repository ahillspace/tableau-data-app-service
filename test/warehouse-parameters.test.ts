import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { dremioProvider } from "../src/extensions/dremio/operations.ts";
import { trinoProvider } from "../src/extensions/trino/operations.ts";
import { buildWarehouseSelect, warehouseReport } from "../src/extensions/warehouse-reporting.ts";

const report = warehouseReport.parse({
  id: "customers",
  relation: ["business", "customers"],
  columns: ["id"],
  parameters: [{ name: "id", column: "id", type: "number" }],
});

for (const [provider, apiBase] of [
  [dremioProvider, "https://tenant.invalid/api/v3"],
  [trinoProvider, "https://tenant.invalid/v1"],
] as const) {
  const operation = provider.operations.find((op) => op.name.endsWith("submit"))!;
  for (const integer of ["9007199254740992", "9007199254740993", "-9007199254740993"]) {
    test(`${provider.id} rejects imprecise equality parameter ${integer} before submitting`, async () => {
      let sends = 0;
      await assert.rejects(async () =>
        operation.run({
          input: operation.input.parse(
            JSON.parse(`{"reportId":"customers","parameters":{"id":${integer}}}`),
          ),
          options: operation.options.parse({ apiBase, reports: [report] }),
          signal: AbortSignal.timeout(1000),
          upstream: {
            request: async () => {
              sends++;
              return { status: 200, headers: [], body: Readable.from(['{"id":"confirmed"}']) };
            },
          },
        }),
      );
      assert.equal(sends, 0);
    });
  }
  test(`${provider.id} retains exact supported numeric and string equality parameters`, async () => {
    for (const value of [
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      1.25,
      "9007199254740993",
    ]) {
      const configured = {
        ...report,
        parameters: [{ name: "id", column: "id", type: typeof value }],
      };
      let sql = "";
      await operation.run({
        input: operation.input.parse({ reportId: "customers", parameters: { id: value } }),
        options: operation.options.parse({ apiBase, reports: [configured] }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          request: async (request) => {
            sql =
              provider.id === "dremio"
                ? JSON.parse(request.body as string).sql
                : (request.body as string);
            return { status: 200, headers: [], body: Readable.from(['{"id":"confirmed"}']) };
          },
        },
      });
      const expected = typeof value === "string" ? `'${value}'` : String(value);
      assert.equal(
        sql,
        `SELECT "id" FROM "business"."customers" WHERE "id" = ${expected} LIMIT 1000`,
      );
    }
  });
}

test("the shared SQL builder rejects an imprecise numeric parameter", () => {
  assert.throws(() => buildWarehouseSelect(report, { id: JSON.parse("9007199254740993") }), {
    code: "warehouse-parameters-invalid",
  });
});
