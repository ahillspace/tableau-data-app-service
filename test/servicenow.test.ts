import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { servicenowProvider } from "../src/extensions/servicenow/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { destination } from "../src/router/router.ts";

const sys_id = "00000000000000000000000000000001";
const options = { instanceOrigin: "https://fixture.service-now.com", table: "incident" };
const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/servicenow-basic.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  {
    ...template.definition,
    id: "servicenow-fixture",
    apiHosts: [`${options.instanceOrigin}/api/now/v2/table/incident`],
  },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [servicenowProvider] });
function operation(name: string) {
  const resolved = registry.resolve(
    `servicenow.records.${name}`,
    { contractMajor: 1, enabled: true, options },
    definition,
  );
  assert.ok(resolved.ready);
  return resolved.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});

test("ServiceNow static templates retain reserved host and correct Basic/Bearer placement", () => {
  for (const kind of ["basic", "oauth-token"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/servicenow-${kind}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(t.definition.apiHosts, ["https://tenant.invalid/api/now/v2/table/incident"]);
    const d = validateDefinition(
      { ...t.definition, id: `servicenow-${kind}` },
      { siteIds: new Set() },
    );
    assert.deepEqual(d.errors, []);
    const request = { target: "", headers: [] as [string, string][] };
    placeCredential(
      request,
      t.definition.credentialPlacement,
      kind === "basic"
        ? { input: { kind: "basic", username: "fixture-user", password: "fixture-password" } }
        : { accessToken: "synthetic-token" },
    );
    assert.deepEqual(request.headers, [
      [
        "authorization",
        kind === "basic"
          ? `Basic ${Buffer.from("fixture-user:fixture-password").toString("base64")}`
          : "Bearer synthetic-token",
      ],
    ]);
  }
});
for (const [name, input, method, status] of [
  ["list", { limit: 25 }, "GET", 200],
  ["get", { sys_id }, "GET", 200],
  ["insert", { values: { short_description: "New request" } }, "POST", 201],
  ["update", { sys_id, values: { short_description: "New title" } }, "PATCH", 200],
] as const) {
  test(`ServiceNow ${name} sends one exact bound-table request and projects selected business fields`, async () => {
    const op = operation(name);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse(input),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.host, `${options.instanceOrigin}/api/now/v2/table/incident`);
          assert.equal(req.method, method);
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            `/api/now/v2/table/incident${name === "get" || name === "update" ? `/${sys_id}` : ""}`,
          );
          const params = new URL(req.path, options.instanceOrigin).searchParams;
          assert.equal(
            params.get("sysparm_fields"),
            "sys_id,number,short_description,state,sys_updated_on",
          );
          assert.equal(params.get("sysparm_exclude_reference_link"), "true");
          if (name === "insert" || name === "update") {
            assert.equal(params.get("sysparm_input_display_value"), "false");
            assert.deepEqual(JSON.parse(String(req.body)), input.values);
          }
          if (name === "list") {
            assert.equal(params.get("sysparm_limit"), "25");
            assert.equal(params.get("sysparm_offset"), "0");
          }
          assert.equal(
            req.headers?.some(([key]) => key.toLowerCase() === "authorization"),
            false,
          );
          const record = {
            sys_id,
            number: "INC123",
            short_description: "Title",
            password: "must-not-return",
            oauth_token: "must-not-return",
          };
          return response({ result: name === "list" ? [record] : record }, status);
        },
      },
    })) as Record<string, unknown>;
    assert.equal(calls, 1);
    assert.equal(result.httpStatus, status);
    assert.equal(result.outcome, "success");
    if (name !== "list") assert.equal(result.sys_id, sys_id);
    assert.ok(!JSON.stringify(result).includes("must-not-return"));
  });
}

test("ServiceNow opaque encoded query is one parameter and short ACL-filtered pages do not imply end", async () => {
  const op = operation("list");
  const query = "active=true^short_descriptionLIKEa & b^ORDERBYsys_id";
  const result = (await op.run({
    input: op.input.parse({ query, offset: 25, limit: 25 }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(
          new URL(req.path, options.instanceOrigin).searchParams.get("sysparm_query"),
          query,
        );
        return { ...response({ result: [] }), headers: [["X-Total-Count", "100"]] };
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "success");
  assert.deepEqual(result.result, []);
  assert.equal(result.total, 100);
  assert.equal(result.offset, 25);
  assert.equal(result.limit, 25);
  assert.equal("hasMore" in result, false);
  assert.equal("nextOffset" in result, false);
});

test("ServiceNow ACL-omitted fields remain absent and reference links are removed", async () => {
  const op = operation("get");
  const config = op.options.parse({
    ...options,
    readFields: ["sys_id", "short_description", "assigned_to"],
  });
  const result = (await op.run({
    input: op.input.parse({ sys_id, displayValue: "all" }),
    options: config,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(
          new URL(req.path, options.instanceOrigin).searchParams.get("sysparm_display_value"),
          "all",
        );
        return response({
          result: {
            sys_id,
            assigned_to: {
              value: "user-id",
              display_value: "Someone",
              link: "https://evil.example/token",
            },
          },
        });
      },
    },
  })) as { result: Record<string, unknown> };
  assert.equal("short_description" in result.result, false);
  assert.deepEqual(result.result.assigned_to, { value: "user-id", display_value: "Someone" });
  assert.ok(!JSON.stringify(result).includes("evil.example"));
});

test("ServiceNow read/write field lists and table choices reject configuration/credential access", async () => {
  const op = operation("update");
  for (const table of [
    "sys_user",
    "sys_properties",
    "oauth_credential",
    "discovery_credentials",
    "sys_db_object",
  ]) {
    assert.equal(op.options.safeParse({ ...options, table }).success, false);
  }
  assert.equal(
    op.options.safeParse({ ...options, readFields: ["assigned_to.password"] }).success,
    false,
  );
  assert.equal(op.options.safeParse({ ...options, writeFields: ["sys_id"] }).success, false);
  assert.equal(op.options.safeParse({ ...options, writeFields: ["u_password"] }).success, false);
  for (const input of [
    { sys_id, values: { priority: "1" }, fields: ["password"] },
    { sys_id, values: { u_arbitrary: "value" } },
  ]) {
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(input),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({});
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === "servicenow-field-not-allowed" &&
        error.upstream === "not-sent",
    );
    assert.equal(calls, 0);
  }
});

test("ServiceNow instance and table bindings cannot widen the saved destination", () => {
  const op = operation("list");
  for (const instanceOrigin of [
    "https://evil.example",
    "https://*.service-now.com",
    "http://fixture.service-now.com",
    "https://fixture.service-now.com/path",
    "https://user@fixture.service-now.com",
    "https://fixture.service-now.com?token=x",
  ]) {
    assert.equal(op.options.safeParse({ instanceOrigin }).success, false);
  }
  assert.throws(() =>
    destination(
      definition,
      "?sysparm_limit=1",
      "https://other.service-now.com/api/now/v2/table/incident",
    ),
  );
  assert.throws(() =>
    destination(
      definition,
      "?sysparm_limit=1",
      `${options.instanceOrigin}/api/now/v2/table/problem`,
    ),
  );
  assert.equal(op.input.safeParse({ table: "sys_user" }).success, false);
  assert.equal(op.input.safeParse({ host: "https://evil.example" }).success, false);
});
for (const status of [400, 401, 403, 404, 429, 302]) {
  test(`ServiceNow HTTP ${status} remains explicit and secret-free without retries`, async () => {
    const op = operation("update");
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse({ sys_id, values: { state: "2" } }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return {
            ...response({ error: { message: "sensitive provider text" } }, status),
            headers: [["Retry-After", "12"]],
          };
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, "failed");
    assert.equal(result.httpStatus, status);
    assert.equal(result.sys_id, sys_id);
    assert.equal(result.retryAfterSeconds, 12);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
    assert.equal(calls, 1);
  });
}

test("ServiceNow uncertain insert and update outcomes are not replayed", async () => {
  for (const name of ["insert", "update"]) {
    const op = operation(name);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse({
        ...(name === "update" ? { sys_id } : {}),
        values: { short_description: "Request" },
      }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          throw new Error("sensitive");
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, "unknown");
    if (name === "update") assert.equal(result.sys_id, sys_id);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
  }
});

test("ServiceNow retains confirmed insert identity if selected fields fail verification", async () => {
  const op = operation("insert");
  const result = (await op.run({
    input: op.input.parse({ values: { short_description: "Title" } }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({ result: { sys_id, short_description: ["invalid cell"] } }, 201);
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.sys_id, sys_id);
  assert.equal(result.httpStatus, 201);
});

test("ServiceNow write bodies are bounded before the upstream request", async () => {
  const op = operation("insert");
  let calls = 0;
  await assert.rejects(
    op.run({
      input: op.input.parse({ values: { description: "x".repeat(500001) } }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({});
        },
      },
    }),
    (error: unknown) =>
      error instanceof ServiceError && error.code === "servicenow-request-too-large",
  );
  assert.equal(calls, 0);
});
