import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { databricksProvider } from "../src/extensions/databricks/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const template = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
  );
const op = (name: string) => {
  const result = databricksProvider.operations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
};
const options = { workspaceOrigin: "https://dbc-fixture.cloud.databricks.com" };
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  onRequest?: (request: ProviderRequest) => void,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        onRequest?.(request);
        return response(value);
      },
    },
  });
}

test("Databricks PAT and M2M templates use reserved exact workspace placeholders", () => {
  for (const name of ["databricks-pat", "databricks-oauth"]) {
    const definition = template(name).definition;
    assert.ok(definitionTemplateSchema.safeParse(definition).success);
    assert.deepEqual(definition.apiHosts, ["https://workspace.invalid"]);
  }
  assert.equal(template("databricks-oauth").definition.ownership, "shared");
  assert.equal(template("databricks-pat").definition.ownership, "personal");
  new Extensions({ providerPackages: [databricksProvider] });
  for (const workspaceOrigin of [
    options.workspaceOrigin,
    "https://adb-123456789.12.azuredatabricks.net",
    "https://1234567890123456.7.gcp.databricks.com",
  ])
    assert.equal(
      op("databricks.statements.get").options.safeParse({ workspaceOrigin }).success,
      true,
    );
  for (const workspaceOrigin of [
    "https://evil.example.com",
    "https://dbc-fixture.cloud.databricks.com.evil.example.com",
    "https://dbc-fixture.cloud.databricks.com/",
    "https://accounts.cloud.databricks.com",
    "https://user@dbc-fixture.cloud.databricks.com",
    "https://*.cloud.databricks.com",
  ]) {
    assert.equal(
      op("databricks.statements.get").options.safeParse({ workspaceOrigin }).success,
      false,
    );
  }
  assert.equal(
    op("databricks.statements.get").input.safeParse({ statement_id: "../other" }).success,
    false,
  );
});

test("Databricks discovery captures exact paginated workspace and Unity Catalog requests", async () => {
  const requests: ProviderRequest[] = [];
  await invoke(
    "databricks.warehouses.list",
    {},
    { warehouses: [{ id: "warehouse", name: "Reporting", state: "RUNNING" }] },
    (request) => requests.push(request),
  );
  assert.deepEqual(
    await invoke(
      "databricks.catalogs.list",
      { page_token: "opaque+/=" },
      { catalogs: [], next_page_token: "still-more" },
      (request) => requests.push(request),
    ),
    { catalogs: [], next_page_token: "still-more" },
  );
  await invoke(
    "databricks.schemas.list",
    { catalog_name: "main" },
    { schemas: [{ name: "sales", catalog_name: "main" }] },
    (request) => requests.push(request),
  );
  await invoke(
    "databricks.tables.list",
    { catalog_name: "main", schema_name: "sales" },
    {
      tables: [
        {
          name: "orders",
          columns: [{ name: "revenue", type_name: "DECIMAL" }],
          storage_location: "s3://not-exposed",
        },
      ],
    },
    (request) => requests.push(request),
  );
  assert.ok(
    requests.every(
      (request) => request.method === "GET" && request.host === options.workspaceOrigin,
    ),
  );
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      "/api/2.0/sql/warehouses",
      "/api/2.1/unity-catalog/catalogs?max_results=0&page_token=opaque%2B%2F%3D",
      "/api/2.1/unity-catalog/schemas?max_results=0&catalog_name=main",
      "/api/2.1/unity-catalog/tables?max_results=0&catalog_name=main&schema_name=sales",
    ],
  );
});

test("Databricks statement lifecycle retains pending and failed IDs, inline strings/nulls and chunk identities", async () => {
  const captures: ProviderRequest[] = [];
  const input = {
    warehouse_id: "warehouse",
    statement: "SELECT :region AS region",
    parameters: [
      { name: "region", value: "North", type: "STRING" },
      { name: "optional", value: null },
    ],
  };
  const pending = { statement_id: "statement-1", status: { state: "PENDING" } };
  assert.deepEqual(
    await invoke("databricks.statements.execute", input, pending, (request) =>
      captures.push(request),
    ),
    pending,
  );
  assert.deepEqual(JSON.parse(String(captures[0]!.body)), {
    ...input,
    row_limit: 1000,
    wait_timeout: "0s",
    disposition: "INLINE",
    format: "JSON_ARRAY",
    byte_limit: 4194304,
  });
  const finished = {
    statement_id: "statement-1",
    status: { state: "SUCCEEDED" },
    manifest: {
      format: "JSON_ARRAY",
      schema: { column_count: 2, columns: [{ name: "region", type_name: "STRING", position: 0 }] },
      total_chunk_count: 2,
      total_row_count: 2,
      truncated: true,
    },
    result: {
      chunk_index: 0,
      row_count: 1,
      row_offset: 0,
      next_chunk_index: 1,
      data_array: [["North", null]],
      next_chunk_internal_link: "/never/follow",
    },
  };
  const projected = await invoke(
    "databricks.statements.get",
    { statement_id: "statement-1" },
    finished,
    (request) => captures.push(request),
  );
  assert.deepEqual(projected, {
    ...finished,
    result: {
      chunk_index: 0,
      row_count: 1,
      row_offset: 0,
      next_chunk_index: 1,
      data_array: [["North", null]],
      external_result: false,
    },
  });
  assert.deepEqual(
    await invoke(
      "databricks.statements.chunk",
      { statement_id: "statement-1", chunk_index: 1 },
      { chunk_index: 1, row_count: 1, row_offset: 1, data_array: [["South", "42"]] },
      (request) => captures.push(request),
    ),
    {
      statement_id: "statement-1",
      chunk: {
        chunk_index: 1,
        row_count: 1,
        row_offset: 1,
        data_array: [["South", "42"]],
        external_result: false,
      },
    },
  );
  assert.deepEqual(
    await invoke(
      "databricks.statements.get",
      { statement_id: "statement-1" },
      {
        statement_id: "statement-1",
        status: {
          state: "FAILED",
          error: {
            error_code: "BAD_REQUEST",
            sql_state: "42601",
            message: "private SQL diagnostic",
          },
        },
      },
    ),
    {
      statement_id: "statement-1",
      status: { state: "FAILED", error: { error_code: "BAD_REQUEST", sql_state: "42601" } },
    },
  );
  assert.deepEqual(
    captures.map((request) => [request.method, request.path]),
    [
      ["POST", "/api/2.0/sql/statements"],
      ["GET", "/api/2.0/sql/statements/statement-1"],
      ["GET", "/api/2.0/sql/statements/statement-1/result/chunks/1"],
    ],
  );
});

test("Databricks external result authorities are omitted and cancellation is only acknowledged", async () => {
  const result = await invoke(
    "databricks.statements.chunk",
    { statement_id: "statement-1", chunk_index: 0 },
    {
      external_links: [
        {
          external_link: "https://storage.example.com/signed-secret",
          next_chunk_internal_link: "/unexpected",
        },
      ],
    },
  );
  assert.deepEqual(result, { statement_id: "statement-1", chunk: { external_result: true } });
  assert.ok(!JSON.stringify(result).includes("signed-secret"));
  let calls = 0;
  const operation = op("databricks.statements.cancel");
  const canceled = await operation.run({
    input: { statement_id: "statement-1" },
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.method, "POST");
        assert.equal(request.path, "/api/2.0/sql/statements/statement-1/cancel");
        return { status: 200, headers: [], body: Readable.from([]) };
      },
    },
  });
  assert.deepEqual(canceled, { statement_id: "statement-1", cancel_requested: true });
  assert.equal(calls, 1);
});

test("Databricks errors and malformed statement envelopes never cause polling or replay", async () => {
  for (const [status, value, code] of [
    [200, { status: { state: "SUCCEEDED" } }, "provider-invalid-response"],
    [403, { error_code: "PERMISSION_DENIED", message: "private" }, "provider-http-error"],
    [429, { error_code: "REQUEST_LIMIT_EXCEEDED" }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    const operation = op("databricks.statements.execute");
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ warehouse_id: "warehouse", statement: "SELECT 1" }),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(value, status), headers: [["Retry-After", "5"]] };
          },
        },
      }),
      { code },
    );
    assert.equal(calls, 1);
  }
});

test("Databricks workspace M2M exchanges Basic client credentials with all-apis and expiry mapping", async () => {
  const parsed = definitionTemplateSchema.parse(template("databricks-oauth").definition);
  assert.ok(parsed.authentication?.method === "client_credentials");
  const definition = {
    ...parsed,
    authentication: {
      ...parsed.authentication,
      tokenEndpoint: options.workspaceOrigin + "/oidc/v1/token",
    },
  } as ConnectionDefinition;
  let calls = 0;
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), options.workspaceOrigin + "/oidc/v1/token");
      assert.equal(
        request.headers.find(([name]) => name === "authorization")?.[1],
        `Basic ${Buffer.from("YOUR_SERVICE_PRINCIPAL_CLIENT_ID:synthetic-secret").toString("base64")}`,
      );
      assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)), {
        grant_type: "client_credentials",
        scope: "all-apis",
      });
      return response({ access_token: "synthetic-access", token_type: "Bearer", expires_in: 3600 });
    },
  } as unknown as Outbound;
  const now = new Date("2026-11-24T00:00:00Z");
  const result = await tokenRequest(
    outbound,
    definition,
    { clientSecret: "synthetic-secret" },
    { grant_type: "client_credentials", scope: "all-apis" },
    false,
    now,
    AbortSignal.timeout(1000),
  );
  assert.ok(definition.authentication.method === "client_credentials");
  const reading = readTokens(definition.authentication.response, result, now);
  assert.equal(reading.kind, "ok");
  if (reading.kind === "ok") {
    assert.equal(reading.credential.expiresAt, "2026-11-24T01:00:00.000Z");
    assert.equal(reading.credential.refreshToken, undefined);
  }
  assert.equal(calls, 1);
});
