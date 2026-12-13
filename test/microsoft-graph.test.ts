import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { microsoftgraphProvider } from "../src/extensions/microsoft-graph/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/microsoft-graph.json", import.meta.url), "utf8"),
);
const op = (name: string) => {
  const result = microsoftgraphProvider.operations.find((entry) => entry.name === name);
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
  request?: (request: ProviderRequest) => void,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(upstream) {
        request?.(upstream);
        return response(value);
      },
    },
  });
}

test("Microsoft Graph template is delegated, tenant-specific setup with reserved endpoints and PKCE", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://graph.microsoft.com/v1.0"]);
  assert.equal(template.definition.authentication.pkce, "S256");
  assert.equal(
    new URL(template.definition.authentication.tokenEndpoint).hostname,
    "identity.invalid",
  );
  const extensions = new Extensions({ providerPackages: [microsoftgraphProvider] });
  const definition = {
    ...template.definition,
    id: "graph",
    authentication: { method: "client_credentials" },
  } as ConnectionDefinition;
  assert.equal(
    extensions.resolve(
      "microsoft-graph.excel.rows.list",
      { contractMajor: 1, enabled: true, options: {} },
      definition,
    ).ready,
    false,
  );
});

test("Graph business reads use one exact v1.0 request each and strip generated download/preview URLs", async () => {
  const captures: ProviderRequest[] = [];
  const inputFile = {
    id: "file",
    name: "Report.xlsx",
    size: 42,
    "@microsoft.graph.downloadUrl": "https://download.example.com/authority",
    thumbnails: [{ large: { url: "https://preview.example.com/authority" } }],
    preview: { url: "https://preview.example.com/authority" },
    parentReference: { id: "parent", driveId: "drive", path: "/private/path" },
  };
  const files = await invoke(
    "microsoft-graph.files.children",
    { driveId: "drive", itemId: "root" },
    { value: [inputFile] },
    (request) => captures.push(request),
  );
  assert.deepEqual(files, {
    value: [
      {
        id: "file",
        name: "Report.xlsx",
        size: 42,
        parentReference: { id: "parent", driveId: "drive" },
      },
    ],
    cursor: null,
  });
  const metadata = await invoke(
    "microsoft-graph.files.get",
    { driveId: "drive", itemId: "file" },
    inputFile,
    (request) => captures.push(request),
  );
  assert.ok(!JSON.stringify(metadata).includes("authority"));
  await invoke(
    "microsoft-graph.drive.get-self",
    {},
    { id: "drive", name: "Business", driveType: "business" },
    (request) => captures.push(request),
  );
  await invoke(
    "microsoft-graph.excel.tables.list",
    { driveId: "drive", itemId: "file" },
    { value: [{ id: "table", name: "Revenue" }] },
    (request) => captures.push(request),
  );
  assert.deepEqual(
    await invoke(
      "microsoft-graph.excel.rows.list",
      { driveId: "drive", itemId: "file", tableId: "Revenue table" },
      { value: [{ index: 0, values: [["North", 42, true, null]] }] },
      (request) => captures.push(request),
    ),
    { value: [{ index: 0, values: [["North", 42, true, null]] }], cursor: null },
  );
  await invoke(
    "microsoft-graph.sharepoint.lists",
    { siteId: "site.example.com,one,two" },
    { value: [{ id: "list", displayName: "Revenue", name: "Revenue" }] },
    (request) => captures.push(request),
  );
  assert.deepEqual(
    await invoke(
      "microsoft-graph.sharepoint.items",
      { siteId: "site", listId: "list" },
      { value: [{ id: "1", fields: { Title: "Revenue", Amount: 42 } }] },
      (request) => captures.push(request),
    ),
    { value: [{ id: "1", fields: { Title: "Revenue", Amount: 42 } }], cursor: null },
  );
  assert.equal(captures.length, 7);
  assert.ok(
    captures.every(
      (request) =>
        request.host === "https://graph.microsoft.com/v1.0" &&
        request.method === "GET" &&
        request.body === undefined,
    ),
  );
  assert.equal(
    captures[0]!.path,
    "/drives/drive/root/children?%24select=id%2Cname%2Csize%2ClastModifiedDateTime%2CeTag%2Cfile%2Cfolder%2CparentReference&%24top=100",
  );
  assert.equal(
    captures[4]!.path,
    "/drives/drive/items/file/workbook/tables/Revenue%20table/rows?%24top=100",
  );
  assert.equal(captures[6]!.path, "/sites/site/lists/list/items?%24expand=fields&%24top=100");
});

test("Graph cursors preserve opaque tokens only for the same original projection and resource", async () => {
  let firstPath = "";
  await invoke(
    "microsoft-graph.files.children",
    { driveId: "drive", itemId: "root", top: 25 },
    { value: [] },
    (request) => {
      firstPath = request.path;
    },
  );
  const next = new URL(`https://graph.microsoft.com/v1.0${firstPath}`);
  next.search += "&$skiptoken=opaque%2b%2f%3dvalue";
  assert.deepEqual(
    await invoke(
      "microsoft-graph.files.children",
      { driveId: "drive", top: 25 },
      { value: [], "@odata.nextLink": next.href },
    ),
    { value: [], cursor: next.href },
  );
  let captured = "";
  await invoke(
    "microsoft-graph.files.children",
    { driveId: "drive", top: 25, cursor: next.href },
    { value: [] },
    (request) => {
      captured = request.path;
    },
  );
  assert.equal(captured, next.pathname.slice("/v1.0".length) + next.search);
  assert.equal(
    new URL(`https://graph.microsoft.com/v1.0${captured}`).searchParams.get("$skiptoken"),
    "opaque+/=value",
  );
  for (const modify of [
    (url: URL) => (url.hostname = "evil.example.com"),
    (url: URL) => (url.pathname = url.pathname.replace("v1.0", "beta")),
    (url: URL) => (url.pathname = url.pathname.replace("/drive/", "/other/")),
    (url: URL) => url.searchParams.set("$select", "id,@microsoft.graph.downloadUrl"),
    (url: URL) => url.searchParams.set("$top", "200"),
    (url: URL) => url.searchParams.append("$skiptoken", "duplicate"),
    (url: URL) => url.searchParams.set("$skip", "1"),
    (url: URL) => (url.hash = "fragment"),
  ]) {
    const unsafe = new URL(next);
    modify(unsafe);
    let calls = 0;
    await assert.rejects(
      invoke(
        "microsoft-graph.files.children",
        { driveId: "drive", top: 25, cursor: unsafe.href },
        { value: [] },
        () => calls++,
      ),
      { code: "invalid-input" },
    );
    assert.equal(calls, 0);
  }
  await assert.rejects(
    invoke(
      "microsoft-graph.files.children",
      { driveId: "drive", top: 25 },
      { value: [], "@odata.nextLink": "https://evil.example.com/next" },
    ),
    { code: "provider-invalid-response" },
  );
});

test("Graph collection pages reject blank or stalled continuations without dropping empty advancing pages", async () => {
  const name = "microsoft-graph.excel.rows.list";
  const input = { driveId: "drive", itemId: "file", tableId: "table", top: 2 };
  const base =
    "https://graph.microsoft.com/v1.0/drives/drive/items/file/workbook/tables/table/rows";
  let calls = 0;
  await assert.rejects(invoke(name, { ...input, cursor: "" }, { value: [] }, () => calls++));
  assert.equal(calls, 0);
  await assert.rejects(invoke(name, input, { value: [], "@odata.nextLink": "" }), {
    code: "provider-invalid-response",
  });
  for (const token of ["$skip=1", "$skiptoken=opaque%2B%2F%3D"]) {
    const cursor = `${base}?$top=2&${token}`;
    const equivalent = new URL(cursor);
    equivalent.searchParams.sort();
    for (const next of [cursor, equivalent.href])
      await assert.rejects(
        invoke(name, { ...input, cursor }, { value: [], "@odata.nextLink": next }),
        { code: "provider-invalid-response" },
      );
    const next = `${base}?$top=2&$skiptoken=different%2B%2F%3D`;
    assert.deepEqual(
      await invoke(name, { ...input, cursor }, { value: [], "@odata.nextLink": next }),
      { value: [], cursor: next },
    );
    assert.deepEqual(await invoke(name, { ...input, cursor }, { value: [] }), {
      value: [],
      cursor: null,
    });
  }
});

test("Graph numeric offsets reject equivalent leading-zero continuations", async () => {
  const name = "microsoft-graph.excel.rows.list";
  const input = { driveId: "drive", itemId: "file", tableId: "table", top: 2 };
  const base =
    "https://graph.microsoft.com/v1.0/drives/drive/items/file/workbook/tables/table/rows";
  for (const [previous, following] of [
    ["2", "02"],
    ["02", "2"],
    ["0", "000"],
    ["9007199254740993", "009007199254740993"],
  ])
    await assert.rejects(
      invoke(
        name,
        { ...input, cursor: `${base}?$top=2&$skip=${previous}` },
        {
          value: [{ index: 2, values: [["row"]] }],
          "@odata.nextLink": `${base}?$top=2&$skip=${following}`,
        },
      ),
      { code: "provider-invalid-response" },
    );
});

test("Graph distinct offsets and opaque tokens retain exact continuation URLs", async () => {
  const name = "microsoft-graph.excel.rows.list";
  const input = { driveId: "drive", itemId: "file", tableId: "table", top: 2 };
  const base =
    "https://graph.microsoft.com/v1.0/drives/drive/items/file/workbook/tables/table/rows";
  for (const [previous, following] of [
    ["$skip=2", "$skip=03"],
    ["$skip=9007199254740992", "$skip=9007199254740993"],
    ["$skiptoken=2", "$skiptoken=02"],
    ["$skip=2", "$skiptoken=2"],
    ["$skiptoken=2", "$skip=02"],
  ]) {
    const next = `${base}?$top=2&${following}`;
    assert.deepEqual(
      await invoke(
        name,
        { ...input, cursor: `${base}?$top=2&${previous}` },
        {
          value: [],
          "@odata.nextLink": next,
        },
      ),
      { value: [], cursor: next },
    );
    let captured = "";
    await invoke(name, { ...input, cursor: next }, { value: [] }, (request) => {
      captured = request.path;
    });
    assert.equal(captured, next.slice("https://graph.microsoft.com/v1.0".length));
  }
});

test("Graph invalid successes and HTTP/429 failures make one request with no retry", async () => {
  for (const [status, value, code] of [
    [200, { value: "wrong" }, "provider-invalid-response"],
    [403, { error: { code: "accessDenied", message: "private" } }, "provider-http-error"],
    [429, { error: {} }, "provider-rate-limited"],
  ] as const) {
    let count = 0;
    const operation = op("microsoft-graph.sharepoint.lists");
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ siteId: "site" }),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return { ...response(value, status), headers: [["Retry-After", "7"]] };
          },
        },
      }),
      { code },
    );
    assert.equal(count, 1);
  }
});

test("Graph OAuth code and refresh requests stay at the configured tenant v2 endpoint", async () => {
  const parsed = definitionTemplateSchema.parse(template.definition);
  assert.ok(parsed.authentication?.method === "authorization_code");
  const tenant = "12345678-1234-4234-8234-123456789abc";
  const endpoint = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
  const definition = {
    ...parsed,
    authentication: {
      ...parsed.authentication,
      tokenEndpoint: endpoint,
      authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    },
  } as ConnectionDefinition;
  let calls = 0;
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), endpoint);
      const body = new URLSearchParams(request.body);
      assert.equal(body.get("client_secret"), "synthetic-secret");
      assert.equal(body.get("client_id"), "YOUR_APPLICATION_CLIENT_ID");
      assert.ok(
        request.headers.some(
          ([name, value]) =>
            name === "content-type" && value.startsWith("application/x-www-form-urlencoded"),
        ),
      );
      if (calls === 1) assert.equal(body.get("code_verifier"), "fixture-verifier");
      else assert.equal(body.get("refresh_token"), "fixture-refresh");
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-next-refresh",
        expires_in: 3600,
        scope: "Files.Read",
      });
    },
  } as unknown as Outbound;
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
    const now = new Date("2026-11-24T00:00:00Z");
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
      assert.equal(reading.credential.refreshToken, "fixture-next-refresh");
    }
  }
  assert.equal(calls, 2);
});
