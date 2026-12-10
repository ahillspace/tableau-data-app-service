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
import type { Outbound } from "../src/platform/outbound.ts";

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
