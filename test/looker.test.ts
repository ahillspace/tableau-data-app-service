import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { lookerProvider } from "../src/extensions/looker/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const template = (id: string) =>
  JSON.parse(readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"));
const options = { apiBase: "https://analytics.example.com:443/api/4.0" };
const op = (name: string) => {
  const item = lookerProvider.operations.find((o) => o.name === name);
  assert.ok(item);
  return item;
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
  capture?: (r: ProviderRequest) => void,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(value);
      },
    },
  });
}
test("Looker presets distinguish expiring login tokens from public OAuth with separate UI/API endpoints", () => {
  new Extensions({ providerPackages: [lookerProvider] });
  for (const id of ["looker", "looker-oauth"]) {
    const t = template(id);
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    const request = { target: "/lookml_models", headers: [] as [string, string][] };
    placeCredential(request, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture" },
    });
    assert.deepEqual(request.headers, [
      [
        id === "looker" ? "Authorization" : "authorization",
        `${id === "looker" ? "token" : "Bearer"} fixture`,
      ],
    ]);
  }
  const oauth = template("looker-oauth").definition;
  assert.equal(oauth.authentication.authorizationEndpoint, "https://ui.invalid/auth");
  assert.equal(oauth.authentication.tokenEndpoint, "https://tenant.invalid/api/token");
  assert.equal(oauth.authentication.pkce, "S256");
  assert.deepEqual(oauth.scopes, ["cors_api"]);
  for (const bad of [
    "http://analytics.example.com/api/4.0",
    "https://a.com/api/4.0?x=1",
    "https://a.com/api/4.0/../token",
    "https://user@a.com/api/4.0",
  ]) {
    assert.equal(op("looker.models.list").options.safeParse({ apiBase: bad }).success, false);
  }
});
test("Looker metadata and dashboard requests are projected and preserve an explicit API port", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const models = await invoke(
    "looker.models.list",
    {},
    [{ name: "sales", explores: [{ name: "orders" }], unexpected: "removed" }],
    capture,
  );
  assert.deepEqual(models, [{ name: "sales", explores: [{ name: "orders" }] }]);
  await invoke(
    "looker.explores.get",
    { model: "sales", explore: "orders" },
    { name: "orders", fields: { dimensions: [{ name: "orders.id", type: "number" }] } },
    capture,
  );
  await invoke(
    "looker.dashboards.search",
    { title: "Sales%", offset: 50 },
    [{ id: "42", title: "Sales" }],
    capture,
  );
  const dashboard = await invoke(
    "looker.dashboards.get",
    { dashboardId: "sales::overview" },
    {
      id: "sales::overview",
      dashboard_elements: [{ id: "1", query_id: "22", look_id: null }],
      embed_url: "https://not-forwarded",
    },
    capture,
  );
  assert.equal("embed_url" in (dashboard as object), false);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((r) => r.host === options.apiBase && r.method === "GET"));
  assert.equal(
    new URL(requests[2]!.path, "https://unit.invalid").searchParams.get("title"),
    "Sales%",
  );
  assert.ok(requests[3]!.path.startsWith("/dashboards/sales%3A%3Aoverview?"));
});
test("Looker inline query submits bounded fields/filters as JSON once and reports limit uncertainty", async () => {
  let request: ProviderRequest | undefined;
  const result = await invoke(
    "looker.queries.run",
    {
      model: "sales",
      explore: "orders",
      fields: ["orders.count"],
      filters: { "orders.status": "complete" },
      limit: 1,
    },
    [{ "orders.count": 5 }],
    (r) => {
      request = r;
    },
  );
  assert.equal(request?.method, "POST");
  assert.equal(
    request?.path,
    "/queries/run/json?cache=true&force_production=true&apply_formatting=false&apply_vis=false",
  );
  assert.deepEqual(JSON.parse(String(request!.body!)), {
    model: "sales",
    view: "orders",
    fields: ["orders.count"],
    filters: { "orders.status": "complete" },
    limit: "1",
  });
  assert.deepEqual(result, {
    rows: [{ "orders.count": 5 }],
    requestedLimit: 1,
    limitReached: true,
  });
  assert.equal(
    op("looker.queries.run").input.safeParse({
      model: "sales",
      explore: "orders",
      fields: ["orders.count"],
      limit: -1,
    }).success,
    false,
  );
  assert.equal(
    op("looker.queries.run").input.safeParse({
      model: "sales",
      explore: "orders",
      fields: ["orders.count"],
      sql: "select 1",
    }).success,
    false,
  );
});
test("Looker invalid envelopes and HTTP failures are not converted to empty success or retried", async () => {
  await assert.rejects(
    invoke(
      "looker.queries.run",
      { model: "sales", explore: "orders", fields: ["orders.count"] },
      { message: "query failed" },
    ),
    { code: "provider-invalid-response" },
  );
  for (const status of [401, 403, 429]) {
    let calls = 0;
    const o = op("looker.models.list");
    await assert.rejects(
      o.run({
        input: {},
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ message: "private upstream detail" }, status);
          },
        },
      }),
      { code: status === 429 ? "provider-rate-limited" : "provider-http-error" },
    );
    assert.equal(calls, 1);
  }
});
test("Looker OAuth exchanges and refreshes JSON without a client secret", async () => {
  const definition = template("looker-oauth").definition as ConnectionDefinition;
  let calls = 0;
  const now = new Date("2026-11-24T00:00:00Z");
  const outbound = {
    async request(url: URL, r: { body?: string; headers?: [string, string][] }) {
      calls++;
      assert.equal(String(url), "https://tenant.invalid/api/token");
      const body = JSON.parse(r.body!);
      assert.equal(body.client_id, "YOUR_REGISTERED_LOOKER_CLIENT_GUID");
      assert.equal(body.client_secret, undefined);
      if (calls === 1) assert.equal(body.code_verifier, "fixture-verifier");
      else assert.equal(body.refresh_token, "fixture-refresh");
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-next",
        expires_in: 3600,
        token_type: "Bearer",
      });
    },
  } as unknown as Outbound;
  for (const refresh of [false, true]) {
    const result = await tokenRequest(
      outbound,
      definition,
      {},
      refresh
        ? {
            grant_type: "refresh_token",
            refresh_token: "fixture-refresh",
            redirect_uri: "https://tdas.example/callback",
          }
        : {
            grant_type: "authorization_code",
            code: "fixture-code",
            code_verifier: "fixture-verifier",
            redirect_uri: "https://tdas.example/callback",
          },
      refresh,
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    const reading = readTokens(definition.authentication.response, result, now);
    assert.equal(reading.kind, "ok");
    if (reading.kind === "ok")
      assert.equal(reading.credential.expiresAt, "2026-11-24T01:00:00.000Z");
  }
  assert.equal(calls, 2);
});

test("Looker rejects a response exceeding the requested inline query limit", async () => {
  await assert.rejects(
    invoke(
      "looker.queries.run",
      { model: "sales", explore: "orders", fields: ["orders.count"], limit: 1 },
      [{ "orders.count": 1 }, { "orders.count": 2 }],
    ),
    { code: "provider-invalid-response" },
  );
});

test("Looker rejects public-result-shaped native objects and owns query metadata", async () => {
  const input = { model: "sales", explore: "orders", fields: ["orders.count"], limit: 1 };
  await assert.rejects(
    invoke("looker.queries.run", input, {
      rows: [{ "orders.count": 1 }, { "orders.count": 2 }],
      requestedLimit: 100,
      limitReached: false,
    }),
    { code: "provider-invalid-response" },
  );
  assert.deepEqual(await invoke("looker.queries.run", input, []), {
    rows: [],
    requestedLimit: 1,
    limitReached: false,
  });
  assert.deepEqual(await invoke("looker.queries.run", input, [{ "orders.count": 1 }]), {
    rows: [{ "orders.count": 1 }],
    requestedLimit: 1,
    limitReached: true,
  });
});

test("Looker HTTP preserves distinct inline query integers without coercing metadata IDs", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [lookerProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "looker",
      displayName: "Looker fixture",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-looker" },
      apiHosts: [options.apiBase],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        ["looker.queries.run", "looker.dashboards.get"].map((name) => [
          name,
          { enabled: true, contractMajor: 1, options },
        ]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: string[] = [];
  let raw =
    '[{"orders.id":9007199254740992,"orders.details":{"ids":[9007199254740993,-9007199254740993,9.007199254740993e15],"safe":9007199254740991,"fraction":1.25,"active":true,"missing":null,"text":"9007199254740993"}},{"orders.id":9007199254740993}]';
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "analytics.example.com") return original(url, init);
    sent.push(url.pathname);
    return { status: 200, headers: [], body: Readable.from([raw]) };
  });
  const result = await f.call("/v1/capabilities/looker/looker.queries.run", {
    bearer: f.app.bearer,
    body: {
      input: {
        model: "sales",
        explore: "orders",
        fields: ["orders.id", "orders.details"],
        limit: 2,
      },
    },
  });
  assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual((await result.json()).result, {
    rows: [
      {
        "orders.id": "9007199254740992",
        "orders.details": {
          ids: ["9007199254740993", "-9007199254740993", "9.007199254740993e15"],
          safe: Number.MAX_SAFE_INTEGER,
          fraction: 1.25,
          active: true,
          missing: null,
          text: "9007199254740993",
        },
      },
      { "orders.id": "9007199254740993" },
    ],
    requestedLimit: 2,
    limitReached: true,
  });
  for (const numeric of [true, false]) {
    raw = numeric ? '{"id":9007199254740993}' : '{"id":"9007199254740993"}';
    const metadata = await f.call("/v1/capabilities/looker/looker.dashboards.get", {
      bearer: f.app.bearer,
      body: { input: { dashboardId: "9007199254740993" } },
    });
    assert.equal(metadata.status, numeric ? 502 : 200, await metadata.clone().text());
    const body = await metadata.json();
    if (numeric) assert.equal(body.error.code, "provider-invalid-response");
    else assert.deepEqual(body.result, { id: "9007199254740993" });
  }
  assert.deepEqual(sent, [
    "/api/4.0/queries/run/json",
    "/api/4.0/dashboards/9007199254740993",
    "/api/4.0/dashboards/9007199254740993",
  ]);
});

test("Looker saved reads retain explicit default and nondefault ports in outbound Host", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [lookerProvider]);
  t.after(() => f.close());
  const original = f.h.outbound.request.bind(f.h.outbound);
  const sent: OutboundRequest[] = [];
  let value: unknown;
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "analytics.example.com") return original(url, init);
    sent.push(init);
    return response(value);
  });
  const reads = [
    ["looker.models.list", {}, []],
    ["looker.explores.get", { model: "sales", explore: "orders" }, { name: "orders" }],
    ["looker.dashboards.search", {}, []],
    ["looker.dashboards.get", { dashboardId: "42" }, { id: "42" }],
    ["looker.queries.run", { model: "sales", explore: "orders", fields: ["orders.count"] }, []],
  ] as const;
  for (const templateId of ["looker", "looker-oauth"]) {
    for (const port of [":443", "", ":19999"]) {
      const apiBase = `https://analytics.example.com${port}/api/4.0`;
      const definitionId = `${templateId}-${port.replace(":", "") || "default"}`;
      const created = await f.call("/v1/admin/definitions", {
        body: {
          ...template(templateId).definition,
          id: definitionId,
          // Both placements use a pre-issued fixture token; acquisition does not select the host.
          authentication: { method: "static" },
          ownership: "shared",
          credential: { kind: "token", value: "synthetic-looker" },
          audience: [f.siteId],
          apiHosts: [apiBase],
          operations: Object.fromEntries(
            reads.map(([name]) => [
              name,
              { enabled: true, contractMajor: 1, options: { apiBase } },
            ]),
          ),
        },
      });
      assert.equal(created.status, 201, await created.clone().text());
      for (const [name, input, result] of reads) {
        value = result;
        const read = await f.call(`/v1/capabilities/${definitionId}/${name}`, {
          bearer: f.app.bearer,
          body: { input },
        });
        assert.equal(read.status, 200, await read.clone().text());
        assert.deepEqual(
          sent.at(-1)?.headers.filter(([k]) => k === "host"),
          [["host", `analytics.example.com${port}`]],
        );
        assert.ok(sent.at(-1)?.rawTarget?.startsWith("/api/4.0/"));
      }
    }
  }
  assert.equal(sent.length, 30);
});
