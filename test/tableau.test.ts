import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/tableau.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition, OutgoingRequest } from "../src/connections/types.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { tableauProvider } from "../src/extensions/tableau/operations.ts";
import { destination } from "../src/router/router.ts";

const id = "11111111-1111-4111-8111-111111111111",
  parent = "22222222-2222-4222-8222-222222222222";
const op = (name: string) => tableauProvider.operations.find((o) => o.name === `tableau.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls++;
          captures.push(r);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const pagination = { pageNumber: "1", pageSize: "100", totalAvailable: "1" };
test("Tableau independent PAT template and eight read contracts are discoverable", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [tableauProvider] });
  assert.equal(template.definition.authentication.method, "tableau_pat");
  assert.equal(template.definition.ownership, "personal");
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "header",
    name: "X-Tableau-Auth",
  });
  assert.equal(tableauProvider.operations.length, 8);
  for (const o of tableauProvider.operations) {
    o.input.parse(o.example);
    assert.deepEqual(o.requirements?.authentication, ["tableau_pat"]);
    assert.deepEqual(o.options.parse({}), {});
  }
});
test("relative reads resolve exclusively under stock template's site base with minted X-Tableau-Auth, never PAT", async () => {
  const captures: ProviderRequest[] = [];
  await run(
    "workbooks.list",
    {},
    { pagination, workbooks: { workbook: [{ id, name: "Workbook" }] } },
    captures,
  );
  const request = captures[0]!;
  assert.equal(request.host, undefined);
  assert.equal(request.method, "GET");
  assert.deepEqual(request.headers, [["accept", "application/json"]]);
  const definition = template.definition as unknown as ConnectionDefinition;
  const resolved = destination(definition, request.path, request.host);
  assert.equal(resolved.origin, "https://tableau.invalid");
  assert.equal(resolved.target, `/api/3.30/sites/${id}/workbooks?pageNumber=1&pageSize=100`);
  const outgoing = {
    method: "GET",
    target: resolved.target,
    headers: request.headers!.slice(),
  } as unknown as OutgoingRequest;
  placeCredential(
    outgoing,
    { kind: "header", name: "X-Tableau-Auth" },
    { accessToken: "synthetic-session" },
  );
  assert.deepEqual(outgoing.headers, [
    ["accept", "application/json"],
    ["X-Tableau-Auth", "synthetic-session"],
  ]);
  assert.equal(JSON.stringify(outgoing).includes("PAT"), false);
});
test("workbook/datasource inventory preserves IDs, native optional values and permission-page counts without secrets/links", async () => {
  const workbook = {
    id,
    name: "Workbook",
    description: "Revenue",
    size: "1",
    showTabs: "false",
    project: { id: parent, name: "Sales" },
    owner: { id: parent },
  };
  assert.deepEqual(
    await run(
      "workbooks.list",
      { pageSize: 1 },
      {
        pagination: { pageNumber: "1", pageSize: "1", totalAvailable: "3" },
        workbooks: {
          workbook: [
            {
              ...workbook,
              webpageUrl: "https://private.test",
              owner: { id: parent, email: "private", name: "private" },
              connections: [{ password: "secret" }],
            },
          ],
        },
      },
    ),
    {
      items: [workbook],
      pagination: { pageNumber: 1, pageSize: 1, totalAvailable: 3, nextPageNumber: 2 },
    },
  );
  const datasource = {
    id,
    name: "Data",
    hasExtracts: true,
    isCertified: "true",
    type: "hyper",
    project: { id: parent },
    owner: { id: parent },
  };
  assert.deepEqual(
    await run(
      "datasources.list",
      {},
      {
        pagination,
        datasources: {
          datasource: [
            {
              ...datasource,
              webpageUrl: "private",
              connections: [{ serverAddress: "private", password: "secret" }],
            },
          ],
        },
      },
    ),
    {
      items: [datasource],
      pagination: { pageNumber: 1, pageSize: 100, totalAvailable: 1, nextPageNumber: null },
    },
  );
});
test("project/view reporting accepts documented view JSON forms and normalizes only pagination", async () => {
  const project = {
    id,
    name: "Project",
    parentProjectId: parent,
    contentCounts: { workbookCount: "12" },
    owner: { id: parent },
  };
  assert.deepEqual(
    await run(
      "projects.list",
      {},
      {
        pagination,
        projects: {
          project: [
            {
              ...project,
              owner: { id: parent, email: "private", fullName: "private", lastLogin: "private" },
            },
          ],
        },
      },
    ),
    {
      items: [project],
      pagination: { pageNumber: 1, pageSize: 100, totalAvailable: 1, nextPageNumber: null },
    },
  );
  const view = {
    id,
    name: "View",
    contentUrl: "Workbook/sheets/View",
    workbook: { id: parent },
    usage: { totalViewCount: "12" },
  };
  for (const views of [[view], { view: [view] }]) {
    const captures: ProviderRequest[] = [];
    assert.deepEqual(
      await run("views.list", { includeUsageStatistics: true }, { pagination, views }, captures),
      {
        items: [view],
        pagination: { pageNumber: 1, pageSize: 100, totalAvailable: 1, nextPageNumber: null },
      },
    );
    assert.ok(captures[0]?.path.endsWith("&includeUsageStatistics=true"));
  }
});
test("single metadata routes and workbook view collection never request data/images/downloads or connections", async () => {
  for (const [family, key] of [
    ["workbooks", "workbook"],
    ["views", "view"],
    ["datasources", "datasource"],
  ] as const) {
    const captures: ProviderRequest[] = [];
    const record = { id, name: "Resource" };
    assert.deepEqual(
      await run(
        `${family}.get`,
        { id },
        { [key]: { ...record, token: "secret", webpageUrl: "private" } },
        captures,
      ),
      record,
    );
    assert.equal(
      captures[0]?.path,
      `/${family}/${id}${family === "views" ? "?includeUsageStatistics=false" : ""}`,
    );
  }
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "workbooks.views",
      { workbookId: id, includeUsageStatistics: true },
      {
        views: {
          view: [{ id, parentProjectId: parent, name: "View", usage: { totalViewCount: 3 } }],
        },
      },
      captures,
    ),
    { items: [{ id, name: "View", usage: { totalViewCount: 3 } }] },
  );
  assert.equal(captures[0]?.path, `/workbooks/${id}/views?includeUsageStatistics=true`);
});
test("empty inventories require documented envelope and valid page metadata, not silent fallbacks", async () => {
  assert.deepEqual(
    await run(
      "workbooks.list",
      {},
      { pagination: { ...pagination, totalAvailable: "0" }, workbooks: {} },
    ),
    {
      items: [],
      pagination: { pageNumber: 1, pageSize: 100, totalAvailable: 0, nextPageNumber: null },
    },
  );
  assert.deepEqual(await run("workbooks.views", { workbookId: id }, { views: {} }), { items: [] });
  for (const body of [
    {},
    { pagination },
    { pagination, workbooks: {} },
    { pagination: { ...pagination, pageNumber: "2" }, workbooks: { workbook: [] } },
    {
      pagination: { ...pagination, totalAvailable: "9007199254740999" },
      workbooks: { workbook: [] },
    },
  ])
    await assert.rejects(run("workbooks.list", {}, body), { code: "tableau-invalid-response" });
  await assert.rejects(run("workbooks.get", { id }, { workbook: { id: parent, name: "Other" } }), {
    code: "tableau-invalid-response",
  });
});
test("caller cannot substitute site/server/auth or fuzzy resource selectors", () => {
  for (const input of [
    { siteId: parent },
    { host: "https://evil.test" },
    { path: "/sites/other" },
    { token: "private" },
    { pageSize: 1001 },
    { pageNumber: 0 },
  ])
    assert.equal(op("projects.list").input.safeParse(input).success, false);
  for (const bad of ["Workbook", "../other", `${id}/connections`, "https://evil.test"])
    assert.equal(op("workbooks.get").input.safeParse({ id: bad }).success, false);
  assert.equal(op("projects.list").options.safeParse({ siteId: parent }).success, false);
});
test("401/403/429 and oversized bodies retain explicit uncertainty and never replay or expose diagnostics", async () => {
  for (const [status, code] of [
    [401, "tableau-http-error"],
    [403, "tableau-http-error"],
    [429, "tableau-rate-limited"],
  ] as const) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(
      run(
        "projects.list",
        {},
        { error: { detail: "secret" } },
        captures,
        status,
        status === 429 ? [["Retry-After", "14"]] : [],
      ),
      (e) => {
        assert.equal((e as any).code, code);
        assert.equal((e as any).upstreamStatus, status);
        if (status === 429) assert.equal((e as any).retryAfterSeconds, 14);
        assert.equal(String(e).includes("secret"), false);
        return true;
      },
    );
    assert.equal(captures.length, 1);
  }
  await assert.rejects(run("projects.list", {}, "x".repeat(8 * 1024 * 1024)), {
    code: "tableau-response-too-large",
  });
});
