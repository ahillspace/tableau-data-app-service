import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import us from "../src/catalog/templates/smartsheet.json" with { type: "json" };
import au from "../src/catalog/templates/smartsheet-au.json" with { type: "json" };
import eu from "../src/catalog/templates/smartsheet-eu.json" with { type: "json" };
import oauth from "../src/catalog/templates/smartsheet-oauth.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest, ProviderResponse } from "../src/extensions/provider.ts";
import { smartsheetProvider } from "../src/extensions/smartsheet/operations.ts";

const response = (value: unknown, status = 200): ProviderResponse => ({
  status,
  headers: [],
  body: Readable.from([JSON.stringify(value)]),
});
const operation = (name: string) => {
  const op = smartsheetProvider.operations.find((o) => o.name === `smartsheet.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  value: unknown,
  inspect?: (request: ProviderRequest) => void,
  status = 200,
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: { region: "eu" },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return response(value, status);
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
test("Smartsheet templates and strict opt-in descriptors install", () => {
  assert.equal(loadCatalog([us, eu, au, oauth]).length, 4);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [smartsheetProvider] }));
  assert.equal(smartsheetProvider.operations.length, 13);
  for (const op of smartsheetProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(
    operation("sheets.get").input.safeParse({ sheetId: "9007199254740992" }).success,
    false,
  );
  assert.equal(operation("sheets.list").input.safeParse({ includeAll: true }).success, false);
  assert.equal(
    operation("sheets.get").input.safeParse({ sheetId: "123", token: "hidden" }).success,
    false,
  );
});
test("Smartsheet sheet pages preserve typed cells and incremental filters", async () => {
  const result = await run(
    "sheets.get",
    { sheetId: "123", pageSize: 10, columnIds: ["456"], rowsModifiedSince: "2026-01-01T00:00:00Z" },
    {
      id: 123,
      version: 4,
      totalRowCount: 40,
      columns: [{ id: 456, type: "MULTI_CONTACT_LIST" }],
      rows: [
        {
          id: 789,
          cells: [
            {
              columnId: 456,
              value: false,
              objectValue: {
                objectType: "MULTI_CONTACT",
                values: [{ email: "business@example.com" }],
              },
            },
            { columnId: 457, value: 0 },
            { columnId: 458 },
          ],
        },
      ],
      permalink: "omitted",
    },
    (request) => {
      assert.equal(request.host, "https://api.smartsheet.eu/2.0");
      assert.equal(request.method, "GET");
      const url = new URL(request.path, "https://example.com");
      assert.equal(url.pathname, "/sheets/123");
      assert.equal(url.searchParams.get("level"), "2");
      assert.equal(url.searchParams.get("columnIds"), "456");
      assert.equal(url.searchParams.get("pageSize"), "10");
    },
  );
  assert.equal((result as any).data.rows[0].cells[0].value, false);
  assert.equal((result as any).data.rows[0].cells[1].value, 0);
  assert.equal((result as any).data.permalink, undefined);
  assert.equal((result as any).unchanged, false);
});
test("Smartsheet abbreviated version check is explicit and malformed identity fails", async () => {
  assert.deepEqual(await run("sheets.get", { sheetId: "123", ifVersionAfter: 5 }, { version: 5 }), {
    data: { version: 5 },
    unchanged: true,
  });
  await assert.rejects(run("sheets.get", { sheetId: "123" }, { version: 5 }), {
    code: "smartsheet-invalid-response",
  });
});
test("Smartsheet uses returned classic page and preserves empty marker page", async () => {
  const page = await run(
    "sheets.list",
    { page: 99 },
    { data: [], pageNumber: 3, pageSize: 100, totalPages: 3, totalCount: 250 },
  );
  assert.equal((page as any).nextPage, undefined);
  const more = await run(
    "sheets.list",
    {},
    { data: [], pageNumber: 1, pageSize: 100, totalPages: 3, totalCount: 250 },
  );
  assert.equal((more as any).nextPage, 2);
  assert.deepEqual(
    await run(
      "folders.children",
      { folderId: "123", lastKey: "opaque+/=" },
      { data: [], lastKey: "next" },
      (req) => {
        assert.match(req.path, /lastKey=opaque%2B%2F%3D/);
      },
    ),
    { data: { data: [], lastKey: "next" } },
  );
});
test("Smartsheet report columns retain virtual identity without requiring source ID", async () => {
  const result = await run(
    "reports.get",
    { reportId: "123" },
    {
      id: 123,
      columns: [{ virtualId: -1, type: "TEXT_NUMBER", title: "Project" }],
      rows: [{ id: 9, sheetId: 10, cells: [{ columnId: 11, virtualColumnId: -1, value: "A" }] }],
    },
  );
  assert.equal((result as any).data.columns[0].virtualId, -1);
});
test("Smartsheet errors are bounded and rate limiting never replays", async () => {
  await assert.rejects(
    run("sheets.version", { sheetId: "123" }, { message: "secret" }, undefined, 429),
    { code: "smartsheet-rate-limited", retryAfterSeconds: 60 },
  );
  await assert.rejects(
    run("sheets.version", { sheetId: "123" }, { message: "secret" }, undefined, 403),
    { code: "smartsheet-http-error" },
  );
  await assert.rejects(run("sheets.version", { sheetId: "123" }, { version: 9007199254740992 }), {
    code: "smartsheet-invalid-response",
  });
});
