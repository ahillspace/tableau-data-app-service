import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { powerbiProvider } from "../src/extensions/powerbi/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/powerbi.json", import.meta.url), "utf8"),
);
const workspaceId = "12345678-1234-4234-8234-123456789abc";
const datasetId = "22345678-1234-4234-8234-123456789abc";
const options = { workspaceId };
const op = (name: string) => {
  const result = powerbiProvider.operations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
};
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (request: ProviderRequest) => void,
  operationOptions: unknown = options,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(operationOptions),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        capture?.(request);
        return response(value);
      },
    },
  });
}

test("Power BI template separates its resource from Graph and bindings require delegated fixed workspace", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://api.powerbi.com/v1.0/myorg"]);
  assert.ok(
    template.definition.scopes.includes(
      "https://analysis.windows.net/powerbi/api/Workspace.Read.All",
    ),
  );
  assert.ok(
    !template.definition.scopes.some((scope: string) => scope.includes("graph.microsoft.com")),
  );
  assert.equal(template.definition.authentication.pkce, "S256");
  assert.equal(
    new URL(template.definition.authentication.tokenEndpoint).hostname,
    "identity.invalid",
  );
  const extensions = new Extensions({ providerPackages: [powerbiProvider] });
  const definition = {
    ...template.definition,
    id: "pbi",
    authentication: { method: "client_credentials" },
  } as ConnectionDefinition;
  assert.equal(
    extensions.resolve(
      "powerbi.reports.list",
      { contractMajor: 1, enabled: true, options },
      definition,
    ).ready,
    false,
  );
  assert.equal(op("powerbi.reports.list").options.safeParse({}).success, false);
  assert.equal(op("powerbi.reports.list").input.safeParse({ workspaceId: "other" }).success, false);
  assert.equal(
    op("powerbi.datasets.execute-queries").input.safeParse({
      datasetId,
      dax: 'EVALUATE ROW("X",1)',
      impersonatedUserName: "other@example.com",
    }).success,
    false,
  );
});

test("Power BI metadata reads stay in one binding workspace and omit embed/result authorities", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (request: ProviderRequest) => requests.push(request);
  await invoke(
    "powerbi.workspaces.list",
    { top: 100, skip: 0 },
    { value: [{ id: workspaceId, name: "Reports" }] },
    capture,
    {},
  );
  assert.deepEqual(
    await invoke(
      "powerbi.reports.list",
      {},
      {
        value: [
          {
            id: "report",
            name: "Revenue",
            datasetId,
            embedUrl: "https://app.powerbi.com/embed",
            embedToken: "secret",
            downloadUrl: "https://storage.example.com/signed",
          },
        ],
      },
      capture,
    ),
    { value: [{ id: "report", name: "Revenue", datasetId }] },
  );
  await invoke(
    "powerbi.dashboards.list",
    {},
    { value: [{ id: "dashboard", displayName: "Revenue", embedUrl: "never" }] },
    capture,
  );
  assert.deepEqual(
    await invoke(
      "powerbi.dashboards.tiles",
      { dashboardId: workspaceId },
      {
        value: [
          {
            id: "tile",
            title: "Revenue",
            embedData: "secret",
            embedUrl: "never",
            reportId: "report",
            datasetId,
          },
        ],
      },
      capture,
    ),
    { value: [{ id: "tile", title: "Revenue", reportId: "report", datasetId }] },
  );
  await invoke(
    "powerbi.datasets.list",
    {},
    {
      value: [
        {
          id: datasetId,
          name: "Revenue",
          isRefreshable: true,
          configuredBy: "private@example.com",
        },
      ],
    },
    capture,
  );
  assert.deepEqual(
    await invoke(
      "powerbi.datasets.refresh-history",
      { datasetId, top: 20 },
      { value: [{ id: 1, status: "Failed", serviceExceptionJson: "private diagnostic" }] },
      capture,
    ),
    { value: [{ id: 1, status: "Failed" }] },
  );
  assert.ok(
    requests.every(
      (request) =>
        request.host === "https://api.powerbi.com/v1.0/myorg" && request.method === "GET",
    ),
  );
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      "/groups?%24top=100&%24skip=0",
      `/groups/${workspaceId}/reports`,
      `/groups/${workspaceId}/dashboards`,
      `/groups/${workspaceId}/dashboards/${workspaceId}/tiles`,
      `/groups/${workspaceId}/datasets`,
      `/groups/${workspaceId}/datasets/${datasetId}/refreshes?%24top=20`,
    ],
  );
});

test("Power BI executes one workspace-scoped DAX request without impersonation and retains rows/labels", async () => {
  let request: ProviderRequest | undefined;
  const rows = [{ "Sales[Year]": 2026, "[Amount]": 42, Empty: null }];
  const result = await invoke(
    "powerbi.datasets.execute-queries",
    { datasetId, dax: 'EVALUATE ROW("Amount",42)' },
    {
      results: [{ tables: [{ rows }] }],
      informationProtectionLabel: { id: "label", name: "Internal" },
    },
    (value) => {
      request = value;
    },
  );
  assert.deepEqual(result, {
    outcome: "success",
    httpStatus: 200,
    datasetId,
    results: [{ tables: [{ rows }] }],
    informationProtectionLabel: { id: "label", name: "Internal" },
    errors: [],
    limits: {
      rowLimit: 1000,
      valueLimit: 10000,
      returnedRows: 1,
      returnedValues: 3,
      truncated: false,
    },
  });
  assert.equal(request?.method, "POST");
  assert.equal(request?.path, `/groups/${workspaceId}/datasets/${datasetId}/executeQueries`);
  assert.deepEqual(JSON.parse(String(request?.body)), {
    queries: [{ query: 'EVALUATE ROW("Amount",42)' }],
    serializerSettings: { includeNulls: true },
  });
});

test("Power BI HTTP200 nested query errors and local projection bounds preserve partial results explicitly", async () => {
  const result = await invoke(
    "powerbi.datasets.execute-queries",
    { datasetId, dax: "EVALUATE Sales", rowLimit: 2, valueLimit: 2 },
    {
      results: [
        {
          error: { code: "DatasetExecuteQueriesError", message: "private DAX diagnostic" },
          tables: [
            {
              rows: [{ A: 1 }, { A: 2 }, { A: 3 }],
              error: { code: "QueryResultTooLarge", message: "private" },
            },
          ],
        },
      ],
    },
  );
  assert.deepEqual(result, {
    outcome: "partial",
    httpStatus: 200,
    datasetId,
    results: [{ tables: [{ rows: [{ A: 1 }, { A: 2 }] }] }],
    errors: [
      { scope: "result", resultIndex: 0, code: "DatasetExecuteQueriesError" },
      { scope: "table", resultIndex: 0, tableIndex: 0, code: "QueryResultTooLarge" },
      { scope: "local-limit", code: "TDAS_RESULT_LIMIT" },
    ],
    limits: { rowLimit: 2, valueLimit: 2, returnedRows: 2, returnedValues: 2, truncated: true },
  });
  const prefix = await invoke(
    "powerbi.datasets.execute-queries",
    { datasetId, dax: "EVALUATE Sales", rowLimit: 10, valueLimit: 2 },
    { results: [{ tables: [{ rows: [{ A: 1 }, { A: 2, B: 3 }, { A: 4 }] }] }] },
  );
  assert.deepEqual((prefix as { results: unknown }).results, [{ tables: [{ rows: [{ A: 1 }] }] }]);
  const failed = await invoke(
    "powerbi.datasets.execute-queries",
    { datasetId, dax: "bad" },
    { error: { code: "DatasetExecuteQueriesError", message: "private" } },
  );
  assert.equal((failed as { outcome: string }).outcome, "error");
  assert.ok(!JSON.stringify(failed).includes("private"));
});

test("Power BI malformed, HTTP and rate-limit failures never retry; empty query tables remain valid", async () => {
  assert.equal(
    (
      (await invoke(
        "powerbi.datasets.execute-queries",
        { datasetId, dax: "EVALUATE Sales" },
        { results: [{ tables: [{ rows: [] }] }] },
      )) as { outcome: string }
    ).outcome,
    "success",
  );
  for (const [status, value, code] of [
    [200, { results: [{ tables: [] }] }, "provider-invalid-response"],
    [403, { error: { code: "Forbidden", message: "private" } }, "provider-http-error"],
    [429, {}, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    const operation = op("powerbi.datasets.execute-queries");
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ datasetId, dax: "EVALUATE Sales" }),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(value, status), headers: [["Retry-After", "6"]] };
          },
        },
      }),
      { code },
    );
    assert.equal(calls, 1);
  }
});

test("Power BI OAuth code/refresh exchange uses a tenant v2 endpoint and maps expiring resource tokens", async () => {
  const parsed = definitionTemplateSchema.parse(template.definition);
  assert.ok(parsed.authentication?.method === "authorization_code");
  const endpoint = `https://login.microsoftonline.com/${workspaceId}/oauth2/v2.0/token`;
  const definition = {
    ...parsed,
    authentication: { ...parsed.authentication, tokenEndpoint: endpoint },
  } as ConnectionDefinition;
  let calls = 0;
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), endpoint);
      const body = new URLSearchParams(request.body);
      assert.equal(body.get("client_secret"), "synthetic-secret");
      assert.equal(body.get("client_id"), "YOUR_APPLICATION_CLIENT_ID");
      if (calls === 1) assert.equal(body.get("code_verifier"), "fixture-verifier");
      else assert.equal(body.get("refresh_token"), "fixture-refresh");
      return response({
        access_token: "synthetic-pbi-access",
        refresh_token: "fixture-replacement",
        expires_in: 3600,
        scope: "Workspace.Read.All",
      });
    },
  } as unknown as Outbound;
  const now = new Date("2026-11-24T00:00:00Z");
  for (const [refresh, parameters] of [
    [
      false,
      {
        grant_type: "authorization_code",
        code: "fixture-code",
        code_verifier: "fixture-verifier",
        redirect_uri: "https://service.test/v1/oauth/callback",
      },
    ],
    [true, { grant_type: "refresh_token", refresh_token: "fixture-refresh" }],
  ] as const) {
    const result = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "synthetic-secret" },
      parameters,
      refresh,
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    const reading = readTokens(definition.authentication.response, result, now);
    assert.equal(reading.kind, "ok");
    if (reading.kind === "ok") {
      assert.equal(reading.credential.expiresAt, "2026-11-24T01:00:00.000Z");
      assert.equal(reading.credential.refreshToken, "fixture-replacement");
    }
  }
  assert.equal(calls, 2);
});

test("Power BI HTTP400 DAX errors retain dataset context without becoming success", async () => {
  const operation = op("powerbi.datasets.execute-queries");
  let calls = 0;
  const result = await operation.run({
    input: operation.input.parse({ datasetId, dax: "invalid" }),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        calls++;
        return response(
          { error: { code: "DatasetExecuteQueriesError", message: "private DAX diagnostic" } },
          400,
        );
      },
    },
  });
  assert.equal((result as { outcome: string }).outcome, "error");
  assert.equal((result as { httpStatus: number }).httpStatus, 400);
  assert.equal((result as { datasetId: string }).datasetId, datasetId);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(calls, 1);
});
