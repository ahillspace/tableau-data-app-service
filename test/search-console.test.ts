import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition, OutgoingRequest } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { searchConsoleProvider } from "../src/extensions/search-console/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/google-search-console.json", import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "gsc-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [searchConsoleProvider] });
const options = { sites: ["sc-domain:example.com", "https://example.com/reports/"] };
function op(name: string) {
  const r = registry.resolve(
    `search-console.${name}`,
    { contractMajor: 1, enabled: true, options },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const row = { keys: ["2026-01-01"], clicks: 10, impressions: 100, ctr: 0.1, position: 2.5 };
const fixtures: Record<string, { path: string; body: unknown }> = {
  "sites.list": {
    path: "/webmasters/v3/sites",
    body: { siteEntry: [{ siteUrl: "sc-domain:example.com", permissionLevel: "SITE_OWNER" }] },
  },
  "sites.get": {
    path: "/webmasters/v3/sites/sc-domain%3Aexample.com",
    body: { siteUrl: "sc-domain:example.com", permissionLevel: "SITE_OWNER" },
  },
  "sitemaps.list": {
    path: "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps",
    body: { sitemap: [{ path: "https://example.com/sitemap.xml", errors: "9007199254740993" }] },
  },
  "sitemaps.get": {
    path: "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml",
    body: { path: "https://example.com/sitemap.xml", errors: "0" },
  },
  "analytics.query": {
    path: "/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query",
    body: {
      rows: [row],
      responseAggregationType: "BY_PROPERTY",
      metadata: { firstIncompleteDate: "2026-01-01" },
    },
  },
  "urls.inspect": {
    path: "/v1/urlInspection/index:inspect",
    body: {
      inspectionResult: {
        indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" },
      },
    },
  },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of searchConsoleProvider.operations)
  test(`${descriptor.name} real OAuth template canonical service wire`, async () => {
    const name = descriptor.name.slice(15),
      o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(
            req.method,
            ["analytics.query", "urls.inspect"].includes(name) ? "POST" : "GET",
          );
          assert.equal(req.host, "https://searchconsole.googleapis.com");
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            fixtures[name]!.path,
          );
          return response(fixtures[name]!.body);
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    if (name === "analytics.query")
      assert.deepEqual((result as { result: unknown }).result, fixtures[name]!.body);
  });
test("analytics AND filters, dimensions and page bounds map to current discovery enums", async () => {
  const o = op("analytics.query");
  const result = await o.run({
    input: o.input.parse({
      ...(o.example as object),
      rowLimit: 1,
      startRow: 25,
      filters: [{ dimension: "COUNTRY", operator: "EQUALS", expression: "usa" }],
    }),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const body = JSON.parse(req.body as string);
        assert.deepEqual(body.dimensionFilterGroups, [
          {
            groupType: "AND",
            filters: [{ dimension: "COUNTRY", operator: "EQUALS", expression: "usa" }],
          },
        ]);
        assert.equal(body.type, "WEB");
        assert.equal(body.dataState, "FINAL");
        assert.equal(body.startRow, 25);
        assert.equal(body.siteUrl, undefined);
        return response({ rows: [row] });
      },
    },
  });
  assert.equal((result as { nextStartRow: number }).nextStartRow, 26);
});
test("property allowlist and URL membership fail before any API request", async () => {
  const o = op("sites.get");
  await assert.rejects(
    o.run({
      input: o.input.parse({ siteUrl: "sc-domain:other.invalid" }),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("not called");
        },
      },
    }),
  );
  const inspect = op("urls.inspect");
  for (const [siteUrl, inspectionUrl] of [
    ["sc-domain:example.com", "https://example.com.evil.invalid/"],
    ["https://example.com/reports/", "https://example.com/reports/../private/"],
  ])
    assert.equal(inspect.input.safeParse({ siteUrl, inspectionUrl }).success, false);
  assert.equal(
    inspect.input.safeParse({
      siteUrl: "sc-domain:example.com",
      inspectionUrl: "https://sub.example.com/path",
    }).success,
    true,
  );
});
test("empty rows are valid while hourly/property/dimension conflicts are rejected", async () => {
  const o = op("analytics.query");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({});
      },
    },
  });
  assert.equal((result as { nextStartRow: unknown }).nextStartRow, null);
  for (const extra of [
    { dimensions: ["DATE", "DATE"] },
    { dimensions: ["HOUR"], dataState: "FINAL" },
    { dimensions: ["PAGE"], aggregationType: "BY_PROPERTY" },
    { rowLimit: 25001 },
  ])
    assert.equal(o.input.safeParse({ ...(o.example as object), ...extra }).success, false);
});
test("safe malformed/permission/throttle errors do not retry", async () => {
  const o = op("urls.inspect");
  for (const [status, body, code] of [
    [200, {}, "searchconsole-invalid-response"],
    [403, { error: { message: "private" } }, "searchconsole-http-error"],
    [429, { message: "private" }, "searchconsole-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(body, status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("OAuth scope is read-only and bearer remains service-custodied at a fixed origin", () => {
  assert.deepEqual(template.definition.scopes, [
    "https://www.googleapis.com/auth/webmasters.readonly",
  ]);
  const req = { target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, template.definition.credentialPlacement, { accessToken: "synthetic" });
  assert.deepEqual(req.headers, [["authorization", "Bearer synthetic"]]);
  assert.throws(() =>
    destination(definition, "/v1/urlInspection/index:inspect", "https://untrusted.invalid"),
  );
});

test("Search Console reports local truncation instead of an unusable offset", async () => {
  const operation = op("analytics.query");
  const input = operation.input.parse({
    ...(operation.example as object),
    startRow: 1000000,
    rowLimit: 1,
  });
  const result = (await operation.run({
    input,
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      request: async () => ({
        status: 200,
        headers: [],
        body: Readable.from([JSON.stringify({ rows: [row] })]),
      }),
    },
  })) as { nextStartRow: unknown; limitReached: boolean };
  assert.equal(result.nextStartRow, null);
  assert.equal(result.limitReached, true);
  assert.equal(
    operation.input.safeParse({ ...(input as object), startRow: 1000001 }).success,
    false,
  );
});
