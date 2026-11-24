import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/airtable.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { airtableProvider } from "../src/extensions/airtable/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

const location = { baseId: "appExample", tableIdOrName: "Tasks / open & active" };
const record = {
  id: "recExample",
  createdTime: "2026-01-01T00:00:00.000Z",
  fields: { Name: "Task", Links: ["recLinked"], Done: false },
};
const response = (
  value: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(value)]) });
function operation(name: string) {
  const value = airtableProvider.operations.find((entry) => entry.name === `airtable.${name}`);
  assert.ok(value, name);
  return value;
}

test("Airtable catalog and installed operations validate strict inputs, IDs and provider batch limits", () => {
  assert.doesNotThrow(() => loadCatalog([template]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [airtableProvider] }));
  assert.equal(airtableProvider.operations.length, 10);
  for (const method of airtableProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of [
      "token",
      "api_key",
      "authorization",
      "headers",
      "host",
      "url",
      "performUpsert",
    ])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
        `${method.name}.${key}`,
      );
  }
  assert.equal(
    operation("records.list").input.safeParse({ ...location, pageSize: 101 }).success,
    false,
  );
  assert.equal(
    operation("records.list").input.safeParse({ ...location, pageSize: 1.5 }).success,
    false,
  );
  assert.equal(
    operation("records.get").input.safeParse({ ...location, recordId: "recOne/../two" }).success,
    false,
  );
  assert.equal(
    operation("records.list").input.safeParse({ ...location, baseId: "../other" }).success,
    false,
  );
  assert.equal(
    operation("records.list").input.safeParse({ ...location, tableIdOrName: ".." }).success,
    false,
  );
  for (const count of [0, 11]) {
    assert.equal(
      operation("records.create-batch").input.safeParse({
        ...location,
        records: Array.from({ length: count }, () => ({ fields: {} })),
      }).success,
      false,
    );
    assert.equal(
      operation("records.update-batch").input.safeParse({
        ...location,
        records: Array.from({ length: count }, (_, i) => ({ id: `rec${i}`, fields: {} })),
      }).success,
      false,
    );
    assert.equal(
      operation("records.delete-batch").input.safeParse({
        ...location,
        records: Array.from({ length: count }, (_, i) => `rec${i}`),
      }).success,
      false,
    );
  }
  assert.equal(
    operation("records.update-batch").input.safeParse({
      ...location,
      records: [
        { id: "recOne", fields: {} },
        { id: "recOne", fields: {} },
      ],
    }).success,
    false,
  );
  assert.equal(
    operation("records.delete-batch").input.safeParse({
      ...location,
      records: ["recOne", "recOne"],
    }).success,
    false,
  );
  assert.equal(
    operation("records.list").input.safeParse({ ...location, cellFormat: "string" }).success,
    false,
  );
  assert.equal(
    operation("records.get").input.safeParse({
      ...location,
      recordId: "recExample",
      cellFormat: "string",
      timeZone: "UTC",
      userLocale: "en",
    }).success,
    true,
  );
});

test("Airtable record listing sends exact formula, native opaque offset and structured filters in one read-only POST", async () => {
  const method = operation("records.list");
  const input = {
    ...location,
    pageSize: 25,
    maxRecords: 200,
    offset: "itr/rec next+page",
    filterByFormula: "AND({Name}='a&b', {Done}=FALSE())",
    view: "Grid view",
    fields: ["Name", "Done"],
    sort: [{ field: "Name", direction: "desc" }],
  };
  let count = 0;
  const data = {
    records: [record],
    offset: "next/native+offset",
    additional_metadata: { preserved: true },
  };
  const result = await method.run({
    input: method.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        count++;
        assert.equal(request.host, "https://api.airtable.com/v0");
        assert.equal(request.path, "/appExample/Tasks%20%2F%20open%20%26%20active/listRecords");
        assert.equal(request.method, "POST");
        const { baseId: _, tableIdOrName: __, ...body } = input;
        assert.deepEqual(JSON.parse(String(request.body)), body);
        return response(data);
      },
    },
  });
  assert.deepEqual(result, data);
  assert.equal(count, 1);
});

test("Airtable metadata and record reads use documented fixed paths and query array encoding", async () => {
  for (const [name, input, expected, data] of [
    [
      "bases.list",
      { offset: "itr/page+2" },
      "/meta/bases?offset=itr%2Fpage%2B2",
      { bases: [{ id: "appExample", name: "Tasks", permissionLevel: "read" }], offset: "next" },
    ],
    [
      "tables.list",
      { baseId: "appExample", include: ["visibleFieldIds"] },
      "/meta/bases/appExample/tables?include%5B%5D=visibleFieldIds",
      {
        tables: [
          {
            id: "tblExample",
            name: "Tasks",
            fields: [],
            views: [{ id: "viwOne", visibleFieldIds: ["fldOne"] }],
          },
        ],
      },
    ],
    [
      "records.get",
      {
        baseId: "appExample",
        tableIdOrName: "tblExample",
        recordId: "recExample",
        returnFieldsByFieldId: true,
      },
      "/appExample/tblExample/recExample?returnFieldsByFieldId=true",
      record,
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input: method.input.parse(input),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.path, expected);
            assert.equal(request.method, "GET");
            return response(data);
          },
        },
      }),
      data,
    );
  }
});

test("Airtable writes keep exact fields, explicit typecast and partial-success metadata without splitting batches", async () => {
  const rows = [{ fields: { Name: "New", Done: false, Links: [], Optional: null } }];
  for (const [name, input, verb, expectedBody, data] of [
    [
      "records.create",
      { ...location, fields: rows[0]?.fields },
      "POST",
      { fields: rows[0]?.fields },
      record,
    ],
    [
      "records.update",
      {
        ...location,
        recordId: "recExample",
        fields: { Links: [], Optional: null },
        typecast: false,
      },
      "PATCH",
      { fields: { Links: [], Optional: null }, typecast: false },
      record,
    ],
    [
      "records.create-batch",
      { ...location, records: rows, typecast: true },
      "POST",
      { records: rows, typecast: true },
      {
        records: [record],
        details: { message: "partialSuccess", reasons: ["attachmentsFailedUploading"] },
      },
    ],
    [
      "records.update-batch",
      { ...location, records: [{ id: "recExample", fields: { Done: true } }] },
      "PATCH",
      { records: [{ id: "recExample", fields: { Done: true } }] },
      { records: [record] },
    ],
  ] as const) {
    const method = operation(name);
    let count = 0;
    const result = await method.run({
      input: method.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          count++;
          assert.equal(request.method, verb);
          assert.deepEqual(JSON.parse(String(request.body)), expectedBody);
          return response(data);
        },
      },
    });
    assert.deepEqual(result, data);
    assert.equal(count, 1);
  }
});

test("Airtable single and batch deletion keep distinct response shapes and explicit record IDs", async () => {
  for (const [name, input, expectedPath, data] of [
    [
      "records.delete",
      { baseId: "appExample", tableIdOrName: "tblExample", recordId: "recExample" },
      "/appExample/tblExample/recExample",
      { id: "recExample", deleted: true },
    ],
    [
      "records.delete-batch",
      { baseId: "appExample", tableIdOrName: "tblExample", records: ["recOne", "recTwo"] },
      "/appExample/tblExample?records%5B%5D=recOne&records%5B%5D=recTwo",
      {
        records: [
          { id: "recOne", deleted: true },
          { id: "recTwo", deleted: true },
        ],
      },
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input: method.input.parse(input),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.path, expectedPath);
            assert.equal(request.method, "DELETE");
            assert.equal(request.body, undefined);
            return response(data);
          },
        },
      }),
      data,
    );
  }
});

test("Airtable limits and errors never replay a mutation or reflect provider diagnostics", async () => {
  const method = operation("records.create");
  for (const [status, headers, code, hint] of [
    [429, [], "airtable-rate-limited", 30],
    [429, [["retry-after", "60"]], "airtable-rate-limited", 60],
    [429, [["retry-after", "invalid"]], "airtable-rate-limited", 30],
    [403, [], "airtable-http-error", undefined],
    [422, [], "airtable-http-error", undefined],
    [500, [], "airtable-http-error", undefined],
  ] as [number, [string, string][], string, number | undefined][]) {
    let count = 0;
    await assert.rejects(
      method.run({
        input: method.example,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return response({ error: { message: "secret field value" } }, status, headers);
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        assert.equal((error as { retryAfterSeconds?: number }).retryAfterSeconds, hint);
        assert.doesNotMatch((error as Error).message, /secret field value/);
        return true;
      },
    );
    assert.equal(count, 1);
  }
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ unexpected: true });
        },
      },
    }),
    { code: "airtable-invalid-response" },
  );
});
