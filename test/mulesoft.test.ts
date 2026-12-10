import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { mulesoftProvider } from "../src/extensions/mulesoft/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";

function definition(kind: "exchange" | "platform" | "monitoring") {
  const template = JSON.parse(
    readFileSync(
      new URL(`../src/catalog/templates/mulesoft-${kind}.json`, import.meta.url),
      "utf8",
    ),
  );
  const parsed = validateDefinition(
    { ...template.definition, id: `mulesoft-${kind}` },
    { siteIds: new Set() },
  );
  assert.deepEqual(parsed.errors, []);
  return { ...parsed.definition, version: 1, generation: 1 } as ConnectionDefinition;
}
const extensions = new Extensions({ providerPackages: [mulesoftProvider] });
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
const op = (name: string) => {
  const resolved = extensions.resolve(
    name,
    { contractMajor: 1, enabled: true, options: {} },
    definition(
      name.startsWith("mulesoft.exchange.")
        ? "exchange"
        : name.startsWith("mulesoft.monitoring.")
          ? "monitoring"
          : "platform",
    ),
  );
  assert.ok(resolved.ready);
  return resolved.installed.operation;
};

for (const operation of mulesoftProvider.operations.filter(
  (o) =>
    !o.name.startsWith("mulesoft.eu.") &&
    !o.name.startsWith("mulesoft.cloudhub2.") &&
    !["mulesoft.apis.policies.list", "mulesoft.apis.contracts.list"].includes(o.name),
)) {
  test(`${operation.name} resolves through its real template and sends one bounded read`, async () => {
    const installed = op(operation.name);
    let count = 0;
    const result = await installed.run({
      input: installed.input.parse(installed.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          count++;
          assert.ok(request.host?.startsWith("https://anypoint.mulesoft.com/"));
          assert.equal(
            request.headers?.some(([key]) => /authorization|client.secret/i.test(key)),
            false,
          );
          if (operation.name.startsWith("mulesoft.exchange.")) {
            assert.equal(request.host, "https://anypoint.mulesoft.com/graph/api/v2");
            assert.equal(request.path, "/graphql");
            assert.equal(request.method, "POST");
            const body = JSON.parse(String(request.body));
            assert.deepEqual(body.variables, installed.input.parse(installed.example));
            assert.match(body.query, /^query TdasExchange/);
            return response({
              data: operation.name.endsWith(".search") ? { assets: [] } : { asset: null },
            });
          }
          const extended: Record<string, { path: string; host: string; body: unknown }> = {
            "mulesoft.monitoring.metrics.list": {
              host: "observability/api/v1",
              path: "/metric_types",
              body: [{ name: "mulesoft.app.inbound" }],
            },
            "mulesoft.monitoring.metrics.describe": {
              host: "observability/api/v1",
              path: "/metric_types/mulesoft.api.summary:describe",
              body: { name: "mulesoft.api.summary", attributes: [], measurements: [] },
            },
            "mulesoft.monitoring.metrics.query": {
              host: "observability/api/v1",
              path: "/metrics:search",
              body: { data: [{ timestamp: 1767225600000, value: 10 }] },
            },
            "mulesoft.cloudhub.applications.get": {
              host: "cloudhub/api",
              path: "/applications/example-app",
              body: {
                domain: "example-app",
                status: "STARTED",
                properties: { secret: "must-not-return" },
              },
            },
            "mulesoft.cloudhub.schedules.list": {
              host: "cloudhub/api",
              path: "/applications/example-app/schedules",
              body: [{ id: "schedule-id", enabled: true, "run-href": "must-not-return" }],
            },
            "mulesoft.apis.get": {
              host: "apimanager/api/v1",
              path: "/organizations/org-id/environments/env-id/apis/1",
              body: {
                organizationId: "org-id",
                environmentId: "env-id",
                apiId: 1,
                endpoint: { uri: "must-not-return" },
              },
            },
          };
          const extra = extended[operation.name];
          if (extra) {
            assert.equal(request.host, `https://anypoint.mulesoft.com/${extra.host}`);
            assert.equal(request.path.split("?")[0], extra.path);
            assert.equal(request.method, operation.name.endsWith("metrics.query") ? "POST" : "GET");
            return response(extra.body);
          }
          assert.equal(request.method, "GET");
          const expectedRoutes: Record<string, [string, string]> = {
            "mulesoft.organizations.get": [
              "https://anypoint.mulesoft.com/accounts/api",
              "/organizations/org-id",
            ],
            "mulesoft.environments.list": [
              "https://anypoint.mulesoft.com/accounts/api",
              "/organizations/org-id/environments",
            ],
            "mulesoft.apis.list": [
              "https://anypoint.mulesoft.com/apimanager/api/v1",
              "/organizations/org-id/environments/env-id/apis",
            ],
            "mulesoft.cloudhub.applications.list": [
              "https://anypoint.mulesoft.com/cloudhub/api",
              "/applications",
            ],
          };
          assert.deepEqual(
            [request.host, request.path.split("?")[0]],
            expectedRoutes[operation.name],
          );
          if (
            operation.name === "mulesoft.apis.list" ||
            operation.name === "mulesoft.environments.list"
          ) {
            const query = new URL(request.path, request.host).searchParams;
            assert.equal(query.get("limit"), "20");
            assert.equal(query.get("offset"), "0");
          }
          if (operation.name === "mulesoft.organizations.get")
            return response({
              id: "org-id",
              name: "Organization",
              clientSecret: "must-not-return",
            });
          if (operation.name === "mulesoft.environments.list")
            return response({
              data: [
                {
                  id: "env",
                  organizationId: "org",
                  name: "Sandbox",
                  type: "sandbox",
                  isProduction: false,
                  clientId: "excluded",
                },
              ],
              total: 1,
            });
          if (operation.name === "mulesoft.apis.list")
            return response({
              total: 1,
              assets: [
                {
                  id: 1,
                  name: "API",
                  apis: [{ id: 2, environmentId: "env", clientSecret: "must-not-return" }],
                },
              ],
            });
          assert.equal(request.host, "https://anypoint.mulesoft.com/cloudhub/api");
          assert.equal(request.headers?.find(([key]) => key === "X-ANYPNT-ORG-ID")?.[1], "org-id");
          assert.equal(request.headers?.find(([key]) => key === "X-ANYPNT-ENV-ID")?.[1], "env-id");
          return response([
            { domain: "app", status: "STARTED", properties: { secret: "must-not-return" } },
          ]);
        },
      },
    });
    assert.equal(count, 1);
    assert.ok(installed.output.safeParse(result).success);
    assert.ok(!JSON.stringify(result).includes("must-not-return"));
  });
}

test("MuleSoft token grant is form client_secret_post and accepts documented absent expiry", async () => {
  const d = definition("exchange");
  assert.equal(d.authentication.method, "client_credentials");
  if (d.authentication.method !== "client_credentials") return;
  assert.deepEqual(d.scopes, []);
  const outbound = {
    async request(url: URL, request: OutboundRequest) {
      assert.equal(url.href, "https://anypoint.mulesoft.com/accounts/api/v2/oauth2/token");
      assert.equal(request.method, "POST");
      const form = new URLSearchParams(String(request.body));
      assert.deepEqual(Object.fromEntries(form), {
        grant_type: "client_credentials",
        client_id: "YOUR_CLIENT_ID",
        client_secret: "synthetic-secret",
      });
      assert.equal(
        request.headers.some(([key]) => key === "authorization"),
        false,
      );
      return response({ access_token: "synthetic-token", token_type: "bearer" });
    },
  } as unknown as Outbound;
  const raw = await tokenRequest(
    outbound,
    d,
    { clientSecret: "synthetic-secret" },
    { grant_type: "client_credentials" },
    false,
    new Date(),
    AbortSignal.timeout(1000),
  );
  const token = readTokens(d.authentication.response, raw, new Date());
  assert.equal(token.kind, "ok");
  if (token.kind === "ok") {
    assert.equal(token.credential.expiresAt, undefined);
    const request = { target: "/graphql", headers: [] as [string, string][] };
    placeCredential(request, d.credentialPlacement, token.credential);
    assert.deepEqual(request.headers, [["authorization", "Bearer synthetic-token"]]);
  }
  const timed = readTokens(
    d.authentication.response,
    { status: 200, body: { access_token: "synthetic-token", expires_in: 60 } },
    new Date("2026-01-01T00:00:00Z"),
  );
  assert.equal(timed.kind, "ok");
  if (timed.kind === "ok") assert.equal(timed.credential.expiresAt, "2026-01-01T00:01:00.000Z");
});

test("MuleSoft filters and identifiers are encoded and transport headers are not caller controlled", async () => {
  const operation = op("mulesoft.environments.list");
  await operation.run({
    input: operation.input.parse({
      organizationId: "org-id",
      search: "Sandbox & Test",
      isProduction: false,
      offset: 20,
      limit: 10,
    }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        const url = new URL(request.path, request.host);
        assert.equal(url.pathname, "/organizations/org-id/environments");
        // ProviderRequest paths are relative to the configured base at dispatch, not URL resolution.
        assert.equal(request.path.split("?")[0], "/organizations/org-id/environments");
        assert.equal(url.searchParams.get("search"), "Sandbox & Test");
        assert.equal(url.searchParams.get("isProduction"), "false");
        return response({ data: [], total: 0 });
      },
    },
  });
});

for (const [status, expected] of [
  [429, "mulesoft-rate-limited"],
  [403, "mulesoft-http-error"],
  [302, "mulesoft-http-error"],
] as const) {
  test(`MuleSoft ${status} is safe and never retried`, async () => {
    const operation = op("mulesoft.exchange.assets.search");
    let count = 0;
    await assert.rejects(
      operation.run({
        input: operation.input.parse(operation.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            count++;
            return {
              ...response({ message: "sensitive upstream details" }, status),
              headers: [["Retry-After", "9"]],
            };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, expected);
        assert.equal(error.retryAfterSeconds, status === 429 ? 9 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(count, 1);
  });
}

for (const data of [undefined, { assets: [{ groupId: "g", assetId: "a" }] }]) {
  test(`MuleSoft Graph errors preserve ${data ? "partial data" : "explicit failure"}`, async () => {
    const operation = op("mulesoft.exchange.assets.search");
    const result = (await operation.run({
      input: operation.input.parse({}),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({
            ...(data ? { data } : {}),
            errors: [{ message: "sensitive", path: ["assets", 0] }],
          });
        },
      },
    })) as { outcome: string; data: unknown };
    assert.equal(result.outcome, data ? "partial" : "error");
    assert.deepEqual(result.data, data ?? null);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
  });
}

test("MuleSoft package rejects arbitrary destinations, invalid paths and unbounded page inputs", () => {
  for (const operation of mulesoftProvider.operations)
    assert.equal(
      operation.input.safeParse({ ...(operation.example as object), host: "https://evil.example" })
        .success,
      false,
    );
  assert.equal(
    op("mulesoft.environments.list").input.safeParse({ organizationId: "../other" }).success,
    false,
  );
  assert.equal(
    op("mulesoft.exchange.assets.search").input.safeParse({ limit: 101 }).success,
    false,
  );
});

test("Exchange validates the selected Graph field and null lookup errors", async () => {
  for (const [name, body, expected] of [
    ["assets.search", { data: {} }, "invalid"],
    ["assets.search", { data: { asset: null } }, "invalid"],
    ["assets.search", { data: { assets: [] } }, "success"],
    ["assets.search", { data: { assets: null } }, "invalid"],
    ["assets.search", { data: { assets: null }, errors: [{ message: "denied" }] }, "error"],
    ["assets.get", { data: { asset: null } }, "success"],
    ["assets.get", { data: { asset: null }, errors: [{ message: "denied" }] }, "error"],
  ] as const) {
    const operation = op(`mulesoft.exchange.${name}`);
    const result = operation.run({
      input: operation.input.parse(operation.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: { request: async () => response(body) },
    });
    if (expected === "invalid")
      await assert.rejects(
        result,
        (error: ServiceError) => error.code === "mulesoft-invalid-response",
      );
    else assert.equal(((await result) as { outcome: string }).outcome, expected);
  }
});

test("Exchange published contracts require the query-selected root field", () => {
  for (const name of ["assets.search", "assets.get", "assets.versions"]) {
    const operation = op(`mulesoft.exchange.${name}`);
    for (const data of [{}, name === "assets.search" ? { asset: null } : { assets: [] }])
      assert.equal(
        operation.output.safeParse({ outcome: "success", httpStatus: 200, data, errors: [] })
          .success,
        false,
      );
  }
});

test("Exchange preserves errors-only and HTTP 400 Graph distinctions", async () => {
  const operation = op("mulesoft.exchange.assets.search");
  for (const [status, body, expected] of [
    [200, { errors: [{ message: "private" }] }, "error"],
    [400, { errors: [{ message: "private" }] }, "error"],
    [400, { data: { assets: [] } }, "invalid"],
    [200, {}, "invalid"],
  ] as const) {
    const pending = operation.run({
      input: operation.input.parse(operation.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: { request: async () => response(body, status) },
    });
    if (expected === "invalid")
      await assert.rejects(pending, { code: "mulesoft-invalid-response" });
    else {
      const result = await pending;
      assert.ok(operation.output.safeParse(result).success);
      assert.equal((result as { outcome: string }).outcome, expected);
      assert.doesNotMatch(JSON.stringify(result), /private/);
    }
  }
});
