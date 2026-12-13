import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import bqTemplate from "../src/catalog/templates/google-bigquery.json" with { type: "json" };
import driveTemplate from "../src/catalog/templates/google-drive.json" with { type: "json" };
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

test("Drive file pages exclude download and resource credentials while retaining shared drive filters and incomplete results", async () => {
  const file = { id: "example_file", name: "Totals", size: "9007199254740993" };
  const q = "'folder_id' in parents and trashed = false";
  const result = await call(
    "drive.files.list",
    { driveId: "team_drive", q, pageToken: "next+/=" },
    {
      files: [
        { ...file, resourceKey: "temporary", webContentLink: "private", thumbnailLink: "private" },
      ],
      incompleteSearch: true,
      nextPageToken: "another",
    },
  );
  assert.deepEqual(result, { files: [file], incompleteSearch: true, nextPageToken: "another" });
  assert.equal(last().host, "https://www.googleapis.com/drive/v3");
  const url = new URL(last().path, last().host);
  assert.equal(url.pathname, "/files");
  assert.equal(url.searchParams.get("corpora"), "drive");
  assert.equal(url.searchParams.get("q"), q);
  assert.equal(url.searchParams.get("pageToken"), "next+/=");
  assert.equal(url.searchParams.get("supportsAllDrives"), "true");
  assert.doesNotMatch(url.searchParams.get("fields")!, /resourceKey|Link/);
  assert.deepEqual(
    await call(
      "drive.files.get",
      { fileId: file.id },
      { ...file, exportLinks: { secret: "private" } },
    ),
    file,
  );
  assert.deepEqual(await call("drive.drives.list", {}, {}), {});
  assert.equal(
    operation("drive.files.get").input.safeParse({ fileId: "../download" }).success,
    false,
  );
});

test("Drive change pages retain deletions and distinguish the next page from the next durable checkpoint", async () => {
  const token = "abc+/=";
  assert.deepEqual(
    await call("drive.changes.start", { driveId: "team_drive" }, { startPageToken: token }),
    { startPageToken: token },
  );
  const removal = { changeType: "file", fileId: "old", removed: true };
  const page = { changes: [removal], nextPageToken: "another" };
  assert.deepEqual(
    await call("drive.changes.list", { driveId: "team_drive", pageToken: token }, page),
    page,
  );
  const url = new URL(last().path, last().host);
  assert.equal(url.pathname, "/changes");
  assert.equal(url.searchParams.get("pageToken"), token);
  assert.equal(url.searchParams.get("includeRemoved"), "true");
  assert.deepEqual(
    await call("drive.changes.list", { pageToken: "another" }, { newStartPageToken: "commit" }),
    { newStartPageToken: "commit" },
  );
  await assert.rejects(call("drive.changes.list", { pageToken: token }, { changes: [] }), {
    code: "provider-invalid-response",
  });
});

test("GA4 historical reports serialize dimensions, filters, sorting and int64 offsets and keep thresholding and quota information", async () => {
  const input = {
    propertyId: "12345",
    dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
    metrics: ["activeUsers"],
    dimensions: ["country"],
    dimensionFilters: [
      { fieldName: "country", matchType: "EXACT", value: "Japan" },
      { fieldName: "city", matchType: "BEGINS_WITH", value: "Tokyo", caseSensitive: true },
    ],
    orderBy: [{ by: "metric", name: "activeUsers", desc: true }],
    offset: 250,
    limit: 5,
    returnPropertyQuota: true,
  };
  const output = {
    dimensionHeaders: [{ name: "country" }],
    metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }],
    rows: [
      { dimensionValues: [{ value: "Japan" }], metricValues: [{ value: "9007199254740993" }] },
    ],
    metadata: { subjectToThresholding: true, dataLossFromOtherRow: true },
    propertyQuota: { tokensPerDay: { remaining: 50 } },
    rowCount: 253,
  };
  assert.deepEqual(await call("analytics.reports.run", input, output), output);
  assert.equal(last().host, "https://analyticsdata.googleapis.com/v1beta");
  assert.equal(last().method, "POST");
  assert.equal(last().path, "/properties/12345:runReport");
  assert.deepEqual(JSON.parse(String(last().body)), {
    dateRanges: input.dateRanges,
    dimensions: [{ name: "country" }],
    metrics: [{ name: "activeUsers" }],
    dimensionFilter: {
      andGroup: {
        expressions: [
          {
            filter: {
              fieldName: "country",
              stringFilter: { matchType: "EXACT", value: "Japan", caseSensitive: false },
            },
          },
          {
            filter: {
              fieldName: "city",
              stringFilter: { matchType: "BEGINS_WITH", value: "Tokyo", caseSensitive: true },
            },
          },
        ],
      },
    },
    orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }],
    offset: "250",
    limit: "5",
    returnPropertyQuota: true,
  });
  const empty = { metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }], rowCount: 0 };
  assert.deepEqual(
    await call(
      "analytics.reports.realtime",
      {
        propertyId: "12",
        metrics: ["activeUsers"],
        minuteRanges: [{ startMinutesAgo: 10, endMinutesAgo: 0 }],
      },
      empty,
    ),
    empty,
  );
  assert.equal(last().path, "/properties/12:runRealtimeReport");
  assert.equal("offset" in JSON.parse(String(last().body)), false);
  assert.ok(
    !operation("analytics.reports.realtime").input.safeParse({
      propertyId: "12",
      metrics: ["a"],
      minuteRanges: [{ startMinutesAgo: 2, endMinutesAgo: 4 }],
    }).success,
  );
  assert.deepEqual(
    await call("analytics.accounts.list", { pageToken: "next" }, { nextPageToken: "final" }),
    { nextPageToken: "final" },
  );
  assert.equal(last().host, "https://analyticsadmin.googleapis.com/v1beta");
  await call(
    "analytics.metadata.get",
    { propertyId: "12" },
    { name: "properties/12/metadata", metrics: [], comparisons: [] },
  );
  assert.equal(last().path, "/properties/12/metadata");
});

test("Calendar event windows expand recurrences and distinguish all-day dates from timed events", async () => {
  const calendarId = "team#calendar@example.com",
    timeMin = "2026-03-01T00:00:00-08:00",
    timeMax = "2026-03-08T00:00:00-08:00";
  const allDay = { id: "a", start: { date: "2026-03-01" }, end: { date: "2026-03-02" } },
    timed = { id: "b", start: { dateTime: timeMin, timeZone: "America/Los_Angeles" } };
  const result = await call(
    "calendar.events.list",
    { calendarId, timeMin, timeMax },
    {
      kind: "calendar#events",
      items: [
        { ...allDay, attendees: [{ email: "private" }], conferenceData: { entryPoints: [] } },
        timed,
      ],
      nextPageToken: "next",
    },
  );
  assert.deepEqual(result, {
    kind: "calendar#events",
    items: [allDay, timed],
    nextPageToken: "next",
  });
  const url = new URL(last().path, last().host);
  assert.equal(last().host, "https://www.googleapis.com/calendar/v3");
  assert.equal(url.pathname, "/calendars/team%23calendar%40example.com/events");
  assert.equal(url.searchParams.get("singleEvents"), "true");
  assert.equal(url.searchParams.get("orderBy"), "startTime");
  assert.equal(url.searchParams.get("timeMin"), timeMin);
  assert.ok(
    !operation("calendar.events.list").input.safeParse({ calendarId, timeMin, timeMax: timeMin })
      .success,
  );
  assert.ok(!operation("calendar.calendars.get").input.safeParse({ calendarId: ".." }).success);
  await call(
    "calendar.events.get",
    { calendarId, eventId: "a" },
    { ...allDay, hangoutLink: "private" },
  );
  assert.ok(last().path.startsWith("/calendars/team%23calendar%40example.com/events/a?"));
  await call("calendar.calendars.list", {}, { kind: "calendar#calendarList", items: [] });
  assert.ok(last().path.startsWith("/users/me/calendarList?"));
});

test("Calendar sync preserves deletions and checkpoints, surfaces expired tokens, and free/busy preserves per-calendar errors", async () => {
  const changed = { id: "old", status: "cancelled" },
    first = { kind: "calendar#events", items: [changed], nextPageToken: "p2" };
  const input = { calendarId: "primary", syncToken: "opaque+/=" };
  assert.deepEqual(await call("calendar.events.sync", input, first), first);
  const done = { kind: "calendar#events", nextSyncToken: "new" };
  assert.deepEqual(await call("calendar.events.sync", { ...input, pageToken: "p2" }, done), done);
  const url = new URL(last().path, last().host);
  assert.equal(url.searchParams.get("showDeleted"), "true");
  assert.equal(url.searchParams.get("singleEvents"), "false");
  assert.equal(url.searchParams.get("pageToken"), "p2");
  assert.equal(url.searchParams.get("syncToken"), input.syncToken);
  assert.equal(url.searchParams.has("orderBy"), false);
  await assert.rejects(call("calendar.events.sync", input, { kind: "calendar#events" }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call("calendar.events.sync", input, { error: { message: "private" } }, 410),
    { code: "provider-http-error", upstreamStatus: 410 },
  );
  const timeMin = "2026-03-01T00:00:00Z",
    timeMax = "2026-03-02T00:00:00Z",
    range = { timeMin, timeMax };
  const output = {
    kind: "calendar#freeBusy",
    ...range,
    calendars: {
      primary: { busy: [{ start: timeMin, end: timeMax }] },
      other: { errors: [{ reason: "notFound" }], busy: [] },
    },
  };
  assert.deepEqual(
    await call("calendar.freebusy.query", { calendarIds: ["primary", "other"], ...range }, output),
    output,
  );
  assert.equal(last().path, "/freeBusy");
  assert.deepEqual(JSON.parse(String(last().body)), {
    ...range,
    calendarExpansionMax: 50,
    items: [{ id: "primary" }, { id: "other" }],
  });
});

test("Drive discovery explains the additional shared-drive grant while metadata remains the default", async () => {
  const [drive] = loadCatalog([driveTemplate]);
  assert.deepEqual(drive?.definition.scopes, [
    "https://www.googleapis.com/auth/drive.metadata.readonly",
  ]);
  assert.match(drive!.description, /drive\.readonly/);
  assert.match(drive!.description, /consent/i);
  const contract = installed.operationContract("google", "google.drive.drives.list");
  assert.match(contract!.description, /drive\.readonly/);
  assert.match(contract!.description, /consent/i);
  const before = requests.length;
  await assert.rejects(
    call(
      "drive.drives.list",
      {},
      {
        error: {
          code: 403,
          message: "private diagnostic",
          errors: [{ reason: "insufficientPermissions" }],
        },
      },
      403,
    ),
    (error: unknown) =>
      error instanceof ServiceError &&
      error.code === "provider-http-error" &&
      error.upstream === "may-have-been-sent" &&
      !error.message.includes("private diagnostic"),
  );
  assert.equal(requests.length, before + 1);
  assert.equal(last().method, "GET");
  assert.equal(last().host, "https://www.googleapis.com/drive/v3");
  assert.equal(new URL(last().path, last().host).pathname, "/drives");
  const page = { drives: [{ id: "team_drive", name: "Reports" }], nextPageToken: "next" };
  assert.deepEqual(await call("drive.drives.list", {}, page), page);
});
