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
import type { OutboundRequest } from "../src/platform/outbound.ts";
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

test("ServiceNow rejects unsafe numeric business identifiers through HTTP before insert or update", {
  timeout: 25000,
}, async (t) => {
  const { intakeFixture } = await import("./support/intake.ts");
  const f = await intakeFixture(false, [servicenowProvider]);
  t.after(() => f.close());
  const names = ["servicenow.records.insert", "servicenow.records.update"];
  const config = { ...options, writeFields: ["u_external_id", "priority"] };
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "snow",
      displayName: "ServiceNow",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-token" },
      apiHosts: [`${options.instanceOrigin}/api/now/v2/table/incident`],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        names.map((name) => [name, { enabled: true, contractMajor: 1, options: config }]),
      ),
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  let calls = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "fixture.service-now.com") return original(url, init);
    calls++;
    assert.deepEqual(JSON.parse(String(init.body)), {
      u_external_id: "9007199254740993",
      priority: 1.5,
    });
    return response({ result: { sys_id } }, init.method === "POST" ? 201 : 200);
  });
  for (const name of names) {
    const identity = name.endsWith("update") ? `"sys_id":"${sys_id}",` : "";
    for (const literal of ["9007199254740993", "-9007199254740993", "1e30"]) {
      const result = await fetch(`${f.origin}/v1/capabilities/snow/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
        },
        body: `{"input":{${identity}"values":{"u_external_id":${literal}}}}`,
      });
      assert.equal(result.status, 400, await result.clone().text());
      assert.equal(calls, names.indexOf(name));
    }
    const valid = await f.call(`/v1/capabilities/snow/${name}`, {
      bearer: f.app.bearer,
      body: {
        input: {
          ...(name.endsWith("update") ? { sys_id } : {}),
          values: { u_external_id: "9007199254740993", priority: 1.5 },
        },
      },
    });
    assert.equal(valid.status, 200, await valid.clone().text());
    assert.equal((await valid.json()).result.outcome, "success");
  }
  assert.equal(calls, 2);
});

test("ServiceNow exact reads and updates verify stored identities without using display labels", async () => {
  const requested = "a0000000000000000000000000000001";
  for (const name of ["get", "update"]) {
    const op = operation(name);
    for (const [displayValue, identityFields, outcome] of [
      ["false", { sys_id: "INC001" }, "unknown"],
      ["false", { sys_id: null }, "unknown"],
      ["false", { sys_id: 12 }, "unknown"],
      ["all", { sys_id: { value: "INC001", display_value: requested } }, "unknown"],
      ["all", { sys_id: { value: null, display_value: requested } }, "unknown"],
      ["all", { sys_id: { value: "b0000000000000000000000000000002" } }, "unknown"],
      ["true", { sys_id: { value: "INC001", display_value: requested } }, "unknown"],
      ["false", { sys_id: requested.toUpperCase() }, "success"],
      ["all", { sys_id: { value: requested.toUpperCase(), display_value: "INC001" } }, "success"],
      ["false", {}, "success"],
      ["all", { sys_id: { display_value: "INC001" } }, "success"],
      ["true", { sys_id: "INC001" }, "success"],
      ["true", { sys_id: "b0000000000000000000000000000002" }, "success"],
    ] as const) {
      let calls = 0;
      const result = op.output.parse(
        await op.run({
          input: op.input.parse({
            sys_id: requested,
            displayValue,
            ...(name === "update" ? { values: { state: "2" } } : {}),
          }),
          options: op.options.parse(options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              calls++;
              return response({ result: { ...identityFields, state: "2" } });
            },
          },
        }),
      ) as Record<string, unknown>;
      assert.equal(result.outcome, outcome, JSON.stringify({ name, displayValue, identityFields }));
      assert.equal(result.httpStatus, 200);
      assert.equal(String(result.sys_id).toLowerCase(), requested);
      if (outcome === "unknown") assert.equal("result" in result, false);
      else assert.deepEqual(result.result, { ...identityFields, state: "2" });
      assert.equal(calls, 1);
    }
  }
});

test("ServiceNow insert does not confirm a display-only identity", async () => {
  const op = operation("insert");
  let calls = 0;
  const result = op.output.parse(
    await op.run({
      input: op.input.parse({ values: { state: "2" }, displayValue: "true" }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({ result: { sys_id } }, 201);
        },
      },
    }),
  ) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.httpStatus, 201);
  assert.equal("sys_id" in result, false);
  assert.deepEqual(result.result, { sys_id });
  assert.equal(calls, 1);
});

test("ServiceNow failed reads and updates retain HTTP-date Retry-After advice without replay", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  for (const name of ["get", "update"]) {
    const op = operation(name);
    for (const [header, seconds] of [
      ["Thu, 01 Jan 2026 00:01:30 GMT", 90],
      ["Wed, 31 Dec 2025 23:59:59 GMT", 0],
      ["90", 90],
      ["not a date", undefined],
      ["99999999999999999999", undefined],
      [undefined, undefined],
    ] as const) {
      let calls = 0;
      const result = op.output.parse(
        await op.run({
          input: op.input.parse({
            sys_id,
            ...(name === "update" ? { values: { state: "2" } } : {}),
          }),
          options: op.options.parse(options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              calls++;
              return {
                ...response({ error: { message: "sensitive provider text" } }, 429),
                headers: header === undefined ? [] : [["Retry-After", header]],
              };
            },
          },
        }),
      ) as Record<string, unknown>;
      assert.equal(result.outcome, "failed");
      assert.equal(result.httpStatus, 429);
      assert.equal(result.sys_id, sys_id);
      assert.equal(result.retryAfterSeconds, seconds);
      assert.equal("retryAfterSeconds" in result, seconds !== undefined);
      assert.equal("result" in result, false);
      assert.ok(!JSON.stringify(result).includes("sensitive"));
      assert.equal(calls, 1);
    }
  }
});
