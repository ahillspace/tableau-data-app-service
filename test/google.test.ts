import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import bqTemplate from "../src/catalog/templates/google-bigquery.json" with { type: "json" };
import sheetsTemplate from "../src/catalog/templates/google-sheets.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { googleProvider } from "../src/extensions/google/operations.ts";
import { bigquery, sheets } from "../src/extensions/google/rest.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const installed = new Extensions({ providerPackages: [googleProvider] });
const options = {};
const requests: ProviderRequest[] = [];
function operation(name: string) {
  const operation = googleProvider.operations.find((o) => o.name === "google." + name);
  assert.ok(operation);
  return operation;
}
async function call(name: string, input: unknown, value: unknown, status = 200) {
  const op = operation(name);
  return await op.run({
    input: op.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(value)]) };
      },
    },
  });
}
function last() {
  return requests.at(-1)!;
}
test("Google OAuth grants are separated by API destination, scope and caller", () => {
  const [s, b] = loadCatalog([sheetsTemplate, bqTemplate]);
  assert.deepEqual(s?.definition.scopes, ["https://www.googleapis.com/auth/spreadsheets.readonly"]);
  assert.deepEqual(b?.definition.scopes, ["https://www.googleapis.com/auth/bigquery"]);
  assert.equal(s?.definition.ownership, "personal");
  assert.equal(b?.definition.authentication?.method, "authorization_code");
  assert.ok(installed.packageContract("google")?.operations.length);
  assert.deepEqual(operation("sheets.values.get").requirements?.apiHosts, [sheets]);
  assert.deepEqual(operation("bigquery.query.run").requirements?.apiHosts, [bigquery]);
});

test("Sheets reads preserve blank ranges and repeated selectors, and never reinterpret formulas by default", async () => {
  const id = "Sheet_001",
    range = "'Quarter 1'!A2:B7";
  const empty = { range, majorDimension: "ROWS" };
  assert.deepEqual(await call("sheets.values.get", { spreadsheetId: id, range }, empty), empty);
  assert.equal(last().host, sheets);
  assert.equal(last().path, `/${id}/values/${encodeURIComponent(range)}`);
  await call(
    "sheets.values.batch-get",
    { spreadsheetId: id, ranges: [range, "Totals!A1"], valueRenderOption: "UNFORMATTED_VALUE" },
    { spreadsheetId: id, valueRanges: [empty, { range: "Totals!A1", values: [[0, false]] }] },
  );
  assert.deepEqual(new URL(last().path, "https://example.invalid").searchParams.getAll("ranges"), [
    range,
    "Totals!A1",
  ]);
  const changes = { spreadsheetId: id, updatedRange: range, updatedRows: 1, updatedCells: 3 };
  await call(
    "sheets.values.update",
    { spreadsheetId: id, range, values: [["=B2+1", null, false, 0]] },
    changes,
  );
  assert.equal(last().method, "PUT");
  assert.ok(last().path.endsWith("?valueInputOption=RAW"));
  assert.deepEqual(JSON.parse(String(last().body)), {
    majorDimension: "ROWS",
    values: [["=B2+1", null, false, 0]],
  });
  await call(
    "sheets.values.append",
    { spreadsheetId: id, range, values: [[2]], valueInputOption: "USER_ENTERED" },
    { spreadsheetId: id, tableRange: "", updates: changes },
  );
  assert.match(last().path, /:append\?valueInputOption=USER_ENTERED$/);
  assert.equal(
    operation("sheets.values.get").input.safeParse({ spreadsheetId: "../other", range: "A1" })
      .success,
    false,
  );
});

test("BigQuery returns resumable job identity, decimal strings, page tokens and provider warnings", async () => {
  const projectId = "example-project",
    jobId = "job_42",
    location = "EU",
    requestId = "eb8d18ce-f14a-4034-838a-b6163a28c682";
  const jobReference = { projectId, jobId, location };
  const pending = { kind: "bigquery#queryResponse", jobComplete: false, jobReference };
  assert.deepEqual(
    await call(
      "bigquery.query.run",
      {
        projectId,
        query: "SELECT @amount",
        parameters: [{ name: "amount", type: "INT64", value: "9007199254740993" }],
        location,
        requestId,
        maximumBytesBilled: "1048576",
      },
      pending,
    ),
    pending,
  );
  assert.equal(last().host, bigquery);
  assert.equal(last().path, "/projects/example-project/queries");
  const body = JSON.parse(String(last().body));
  assert.equal(body.useLegacySql, false);
  assert.equal(body.dryRun, false);
  assert.equal(body.requestId, requestId);
  assert.equal(body.maximumBytesBilled, "1048576");
  assert.deepEqual(body.queryParameters, [
    {
      name: "amount",
      parameterType: { type: "INT64" },
      parameterValue: { value: "9007199254740993" },
    },
  ]);
  const pageToken = "a+/=token";
  const result = {
    kind: "bigquery#getQueryResultsResponse",
    jobComplete: true,
    jobReference,
    totalRows: "9007199254740994",
    rows: [{ f: [{ v: "9007199254740993" }] }],
    errors: [{ reason: "responseTooLarge", message: "Intermediate stage" }],
  };
  assert.deepEqual(
    await call("bigquery.query.results", { ...jobReference, pageToken }, result),
    result,
  );
  assert.equal(last().method, "GET");
  const url = new URL(last().path, "https://example.invalid");
  assert.equal(url.pathname, "/projects/example-project/queries/job_42");
  assert.equal(url.searchParams.get("pageToken"), pageToken);
  assert.equal(url.searchParams.get("location"), "EU");
  await call(
    "bigquery.query.estimate",
    { projectId, query: "SELECT 1" },
    { kind: "bigquery#queryResponse", totalBytesProcessed: "100" },
  );
  assert.equal(JSON.parse(String(last().body)).dryRun, true);
});

test("BigQuery metadata, empty pages and errors preserve provider pagination and single dispatch", async () => {
  const projectId = "example-project",
    datasetId = "demo",
    tableId = "facts";
  await call(
    "bigquery.datasets.list",
    { projectId },
    { kind: "bigquery#datasetList", unreachable: ["EU"] },
  );
  assert.match(last().path, /^\/projects\/example-project\/datasets/);
  const page = { kind: "bigquery#tableDataList", totalRows: "0" };
  assert.deepEqual(
    await call(
      "bigquery.tables.rows",
      { projectId, datasetId, tableId, selectedFields: ["account", "revenue"] },
      page,
    ),
    page,
  );
  assert.equal(
    new URL(last().path, "https://example.invalid").searchParams.get("selectedFields"),
    "account,revenue",
  );
  assert.equal(
    operation("bigquery.tables.rows").input.safeParse({ projectId: "../a", datasetId, tableId })
      .success,
    false,
  );
  const before = requests.length;
  await assert.rejects(
    call(
      "bigquery.query.run",
      { projectId, query: "SELECT 1" },
      { error: { message: "private" } },
      403,
    ),
    (e: unknown) =>
      e instanceof ServiceError &&
      e.code === "provider-http-error" &&
      !e.message.includes("private"),
  );
  assert.equal(requests.length, before + 1);
  await assert.rejects(
    call("bigquery.query.results", { projectId, jobId: "j" }, {}),
    (e: unknown) => e instanceof ServiceError && e.code === "provider-invalid-response",
  );
});
