import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { salesforceProvider } from "../src/extensions/salesforce/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/salesforce.json", import.meta.url), "utf8"),
);
const tenantOrigin = "https://fixture.my.salesforce.com";
const options = { tenantOrigin, apiVersion: "68.0" };
const op = (name: string) => {
  const result = salesforceProvider.operations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
};
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from(status === 204 ? [] : [JSON.stringify(value)]),
});

test("Salesforce uses reserved setup placeholders and exact canonical My Domain operation options", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://tenant.invalid"]);
  assert.equal(template.definition.authentication.pkce, "S256");
  new Extensions({ providerPackages: [salesforceProvider] });
  for (const origin of [
    tenantOrigin,
    "https://fixture--uat.sandbox.my.salesforce.com",
    "https://fixture.develop.my.salesforce.com",
  ])
    assert.equal(op("salesforce.query").options.safeParse({ tenantOrigin: origin }).success, true);
  for (const origin of [
    "https://evil.example.com",
    "https://fixture.my.salesforce.com/",
    "https://fixture.my.salesforce.com.evil.example.com",
    "https://fixture.my.salesforce.com:8443",
    "https://user@fixture.my.salesforce.com",
    "https://*.my.salesforce.com",
  ])
    assert.equal(op("salesforce.query").options.safeParse({ tenantOrigin: origin }).success, false);
  assert.equal(
    op("salesforce.records.get").input.safeParse({
      sObject: "Account/Other",
      recordId: "001000000000001AAA",
    }).success,
    false,
  );
});

test("Salesforce native request capture covers schema discovery, one-page SOQL and confirmed CRUD", async () => {
  const requests: ProviderRequest[] = [];
  const replies = [
    response([{ label: "Winter 27", url: "/services/data/v68.0", version: "68.0" }]),
    response({ sobjects: [{ name: "Account", label: "Account" }] }),
    response({ name: "Account", fields: [{ name: "Name", type: "string", createable: true }] }),
    response({
      totalSize: 2,
      done: false,
      records: [{ Id: "001000000000001AAA" }],
      nextRecordsUrl: "/services/data/v68.0/query/01g000000000001AAA-1",
    }),
    response({ totalSize: 2, done: true, records: [{ Id: "001000000000002AAA" }] }),
    response({ Id: "001000000000001AAA", Name: "Review" }),
    response({ id: "001000000000003AAA", success: true, errors: [] }, 201),
    response(null, 204),
  ];
  async function call(name: string, input: unknown) {
    const operation = op(name);
    return operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          requests.push(request);
          const reply = replies.shift();
          assert.ok(reply);
          return reply;
        },
      },
    }) as Promise<{ outcome: string; data: Record<string, unknown> }>;
  }
  await call("salesforce.versions.list", {});
  await call("salesforce.sobjects.list", {});
  await call("salesforce.sobjects.describe", { sObject: "Account" });
  const page = await call("salesforce.query", { soql: "SELECT Id FROM Account" });
  await call("salesforce.query-more", { nextRecordsUrl: page.data.nextRecordsUrl });
  await call("salesforce.records.get", {
    sObject: "Account",
    recordId: "001000000000001AAA",
    fields: ["Id", "Name"],
  });
  const created = await call("salesforce.records.create", {
    sObject: "Account",
    fields: { Name: "Review" },
  });
  const updated = await call("salesforce.records.update", {
    sObject: "Account",
    recordId: created.data.id,
    fields: { Name: "Reviewed" },
  });
  assert.deepEqual(updated.data, { id: "001000000000003AAA", success: true });
  assert.equal(replies.length, 0);
  assert.ok(requests.every((request) => request.host === tenantOrigin));
  assert.deepEqual(
    requests.map((request) => [request.method, request.path]),
    [
      ["GET", "/services/data/"],
      ["GET", "/services/data/v68.0/sobjects/"],
      ["GET", "/services/data/v68.0/sobjects/Account/describe/"],
      ["GET", "/services/data/v68.0/query?q=SELECT+Id+FROM+Account"],
      ["GET", "/services/data/v68.0/query/01g000000000001AAA-1"],
      ["GET", "/services/data/v68.0/sobjects/Account/001000000000001AAA?fields=Id%2CName"],
      ["POST", "/services/data/v68.0/sobjects/Account/"],
      ["PATCH", "/services/data/v68.0/sobjects/Account/001000000000003AAA"],
    ],
  );
  assert.deepEqual(JSON.parse(String(requests[6]!.body)), { Name: "Review" });
});

test("Salesforce continuation rejects cross-tenant, wrong-version, encoded and unrelated routes before sending", async () => {
  for (const nextRecordsUrl of [
    "https://fixture.my.salesforce.com/services/data/v68.0/query/locator",
    "//evil.example.com/locator",
    "/services/data/v67.0/query/locator",
    "/services/data/v68.0/query/../sobjects",
    "/services/data/v68.0/query/%2fother",
    "/services/data/v68.0/query/locator?foo=bar",
    "/services/data/v68.0/sobjects/Account",
  ]) {
    let calls = 0;
    await assert.rejects(
      op("salesforce.query-more").run({
        input: { nextRecordsUrl },
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({});
          },
        },
      }),
      { code: "invalid-input" },
    );
    assert.equal(calls, 0);
  }
});

test("Salesforce errors retain safe codes and fields, rate limits and malformed results never retry", async () => {
  for (const status of [400, 401, 403]) {
    let calls = 0;
    const result = await op("salesforce.records.create").run({
      input: { sObject: "Account", fields: { Name: "x" } },
      options,
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response(
            [
              {
                errorCode: "REQUIRED_FIELD_MISSING",
                message: "private diagnostic",
                fields: ["Name"],
              },
            ],
            status,
          );
        },
      },
    });
    assert.deepEqual(result, {
      outcome: "error",
      httpStatus: status,
      data: null,
      errors: [{ code: "REQUIRED_FIELD_MISSING", fields: ["Name"] }],
    });
    assert.equal(calls, 1);
  }
  for (const [status, value, code] of [
    [200, { unexpected: true }, "provider-invalid-response"],
    [429, { message: "private" }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      op("salesforce.sobjects.list").run({
        input: {},
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(value, status), headers: [["Retry-After", "12"]] };
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError && error.code === code && !error.message.includes("private"),
    );
    assert.equal(calls, 1);
  }
});

test("Salesforce OAuth exchanges and refreshes form parameters at the explicit tenant, without trusting instance_url", async () => {
  const parsed = definitionTemplateSchema.parse(template.definition);
  assert.ok(parsed.authentication?.method === "authorization_code");
  const definition = {
    ...parsed,
    authentication: {
      ...parsed.authentication,
      authorizationEndpoint: tenantOrigin + "/services/oauth2/authorize",
      tokenEndpoint: tenantOrigin + "/services/oauth2/token",
      clientAuthentication: { method: "client_secret_post", clientId: "fixture-client" },
    },
    apiHosts: [tenantOrigin],
  } as ConnectionDefinition;
  const captures: { url: string; body: URLSearchParams }[] = [];
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      assert.ok(
        request.headers.some(
          ([name, value]) =>
            name === "content-type" && value.startsWith("application/x-www-form-urlencoded"),
        ),
      );
      captures.push({ url: String(url), body: new URLSearchParams(request.body) });
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        instance_url: "https://evil.example.com",
        scope: "api refresh_token",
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
    const result = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "fixture-secret" },
      parameters,
      refresh,
      new Date("2026-11-24T00:00:00Z"),
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    const tokens = readTokens(definition.authentication.response, result, new Date());
    assert.equal(tokens.kind, "ok");
    if (tokens.kind === "ok") {
      assert.equal(tokens.credential.accessToken, "fixture-access");
      assert.equal(tokens.credential.refreshToken, "fixture-refresh");
      assert.equal(tokens.credential.expiresAt, undefined);
      assert.equal("instance_url" in tokens.credential, false);
    }
  }
  assert.ok(captures.every((request) => request.url === tenantOrigin + "/services/oauth2/token"));
  assert.equal(captures[0]!.body.get("code_verifier"), "fixture-verifier");
  assert.equal(captures[1]!.body.get("refresh_token"), "fixture-refresh");
  assert.ok(captures.every((request) => request.body.get("client_secret") === "fixture-secret"));
});

test("Salesforce deletion targets one exact record and retains confirmed identity", async () => {
  let calls = 0;
  const operation = op("salesforce.records.delete");
  const result = await operation.run({
    input: { sObject: "Account", recordId: "001000000000001AAA" },
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.method, "DELETE");
        assert.equal(request.host, tenantOrigin);
        assert.equal(request.path, "/services/data/v68.0/sobjects/Account/001000000000001AAA");
        assert.equal(request.body, undefined);
        return response(null, 204);
      },
    },
  });
  assert.deepEqual(result, {
    outcome: "success",
    httpStatus: 204,
    data: { id: "001000000000001AAA", success: true },
    errors: [],
  });
  assert.equal(calls, 1);
});

test("incomplete Salesforce pages must issue a consumable pinned-version locator", async () => {
  for (const nextRecordsUrl of [
    undefined,
    "/services/data/v67.0/query/locator",
    "https://example.com/locator",
  ]) {
    const operation = op("salesforce.query");
    await assert.rejects(
      operation.run({
        input: operation.input.parse(operation.example),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          request: async () => response({ totalSize: 1, done: false, records: [], nextRecordsUrl }),
        },
      }),
      (error: ServiceError) => error.code === "provider-invalid-response",
    );
  }
});

test("both Salesforce query page producers enforce the consumer locator length boundary", async () => {
  const prefix = "/services/data/v68.0/query/";
  for (const name of ["salesforce.query", "salesforce.query-more"]) {
    const operation = op(name);
    for (const length of [4096, 4097]) {
      const nextRecordsUrl = prefix + "a".repeat(length - prefix.length);
      const result = operation.run({
        input: operation.input.parse(operation.example),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          request: async () => response({ totalSize: 1, done: false, records: [], nextRecordsUrl }),
        },
      });
      if (length === 4097) await assert.rejects(result, { code: "provider-invalid-response" });
      else {
        const page = (await result) as { data: { nextRecordsUrl: string } };
        assert.equal(
          op("salesforce.query-more").input.safeParse({ nextRecordsUrl: page.data.nextRecordsUrl })
            .success,
          true,
        );
        let target = "";
        const more = op("salesforce.query-more");
        await more.run({
          input: more.input.parse({ nextRecordsUrl: page.data.nextRecordsUrl }),
          options,
          signal: AbortSignal.timeout(1000),
          upstream: {
            request: async (request) => {
              target = request.path;
              return response({ totalSize: 0, done: true, records: [] });
            },
          },
        });
        assert.equal(target, nextRecordsUrl);
      }
    }
  }
});
