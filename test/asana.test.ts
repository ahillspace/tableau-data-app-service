import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { asanaProvider } from "../src/extensions/asana/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";

const gid = "1234567890123456";
function definition(kind: "pat" | "oauth") {
  const t = JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/asana-${kind}.json`, import.meta.url), "utf8"),
  );
  const r = validateDefinition({ ...t.definition, id: `asana-${kind}` }, { siteIds: new Set() });
  assert.deepEqual(r.errors, []);
  return { ...r.definition, version: 1, generation: 1 } as ConnectionDefinition;
}
const registry = new Extensions({ providerPackages: [asanaProvider] });
function operation(name: string) {
  const resolved = registry.resolve(
    `asana.${name}`,
    { contractMajor: 1, enabled: true, options: {} },
    definition("pat"),
  );
  assert.ok(resolved.ready);
  return resolved.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const routes: Record<string, [string, string, string, boolean]> = {
  viewer: ["GET", "/users/me", "user", false],
  "workspaces.list": ["GET", "/workspaces", "workspace", true],
  "projects.list": ["GET", `/workspaces/${gid}/projects`, "project", true],
  "projects.get": ["GET", `/projects/${gid}`, "project", false],
  "portfolios.list": ["GET", "/portfolios", "portfolio", true],
  "portfolios.get": ["GET", `/portfolios/${gid}`, "portfolio", false],
  "portfolios.items.list": ["GET", `/portfolios/${gid}/items`, "project", true],
  "tasks.list": ["GET", `/projects/${gid}/tasks`, "task", true],
  "tasks.get": ["GET", `/tasks/${gid}`, "task", false],
  "custom-fields.get": ["GET", `/custom_fields/${gid}`, "custom_field", false],
  "projects.custom-fields.list": [
    "GET",
    `/projects/${gid}/custom_field_settings`,
    "custom_field_setting",
    true,
  ],
  "tasks.stories.list": ["GET", `/tasks/${gid}/stories`, "story", true],
  "tasks.create": ["POST", "/tasks", "task", false],
  "tasks.update": ["PUT", `/tasks/${gid}`, "task", false],
  "tasks.comments.create": ["POST", `/tasks/${gid}/stories`, "story", false],
};
for (const descriptor of asanaProvider.operations) {
  test(`${descriptor.name} is registered and uses its documented route and fixed reporting fields`, async () => {
    const name = descriptor.name.slice("asana.".length);
    const spec = routes[name];
    assert.ok(spec);
    const op = operation(name);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.host, "https://app.asana.com/api/1.0");
          assert.equal(req.method, spec[0]);
          assert.equal(req.path.split("?")[0], spec[1]);
          const query = new URL(req.path, "https://app.asana.com").searchParams;
          assert.ok(query.get("opt_fields")?.includes("gid,resource_type"));
          if (spec[3]) assert.equal(query.get("limit"), "25");
          if (name === "portfolios.list") {
            assert.equal(query.get("owner"), "me");
            assert.equal(query.get("workspace"), gid);
          }
          if (req.body) {
            const body = JSON.parse(String(req.body));
            assert.ok(body.data);
            if (name === "tasks.create") {
              assert.equal(body.data.workspace, gid);
              assert.equal("workspace_gid" in body.data, false);
            }
            if (name === "tasks.update") assert.deepEqual(body.data, { completed: true });
            if (name === "tasks.comments.create")
              assert.deepEqual(body.data, { text: "Example comment" });
          }
          assert.equal(
            req.headers?.some(([key]) => key.toLowerCase() === "authorization"),
            false,
          );
          return response(
            {
              data: spec[3] ? [{ gid, resource_type: spec[2] }] : { gid, resource_type: spec[2] },
              ...(spec[3] ? { next_page: null } : {}),
            },
            spec[0] === "POST" ? 201 : 200,
          );
        },
      },
    })) as Record<string, unknown>;
    assert.equal(calls, 1);
    assert.equal(result.outcome, "success");
    assert.ok(op.output.safeParse(result).success);
  });
}

test("Asana PAT and OAuth templates are personal Bearer connections with granular read scopes", () => {
  for (const kind of ["pat", "oauth"] as const) {
    const d = definition(kind);
    assert.equal(d.ownership, "personal");
    assert.deepEqual(d.apiHosts, ["https://app.asana.com/api/1.0"]);
    const request = { target: "/tasks", headers: [] as [string, string][] };
    placeCredential(request, d.credentialPlacement, { accessToken: "synthetic-asana-token" });
    assert.deepEqual(request.headers, [["authorization", "Bearer synthetic-asana-token"]]);
    if (kind === "oauth") {
      assert.ok(d.scopes.includes("portfolios:read"));
      assert.ok(d.scopes.includes("custom_fields:read"));
      assert.equal(
        d.scopes.some((scope) => scope.endsWith(":write") || scope === "default"),
        false,
      );
    }
  }
});

test("Asana OAuth code and refresh use form client_secret_post and standard token mapping", async () => {
  const d = definition("oauth");
  assert.equal(d.authentication.method, "authorization_code");
  if (d.authentication.method !== "authorization_code") return;
  assert.equal(d.authentication.pkce, "S256");
  assert.equal(d.authentication.authorizationEndpoint, "https://app.asana.com/-/oauth_authorize");
  for (const refresh of [false, true]) {
    let calls = 0;
    const outbound = {
      async request(url: URL, req: OutboundRequest) {
        calls++;
        assert.equal(url.href, "https://app.asana.com/-/oauth_token");
        const body = new URLSearchParams(String(req.body));
        assert.equal(body.get("client_id"), "YOUR_CLIENT_ID");
        assert.equal(body.get("client_secret"), "synthetic-client-secret");
        assert.equal(body.get("grant_type"), refresh ? "refresh_token" : "authorization_code");
        if (!refresh) assert.equal(body.get("code_verifier"), "synthetic-verifier");
        return response({
          access_token: "synthetic-access",
          ...(refresh ? {} : { refresh_token: "synthetic-refresh" }),
          expires_in: 3600,
          scope: "tasks:read projects:read",
        });
      },
    } as unknown as Outbound;
    const result = await tokenRequest(
      outbound,
      d,
      { clientSecret: "synthetic-client-secret" },
      refresh
        ? { grant_type: "refresh_token", refresh_token: "synthetic-refresh" }
        : {
            grant_type: "authorization_code",
            code: "synthetic-code",
            code_verifier: "synthetic-verifier",
            redirect_uri: "https://service.example.invalid/v1/oauth/callback",
          },
      refresh,
      new Date(),
      AbortSignal.timeout(1000),
    );
    const tokens = readTokens(d.authentication.response, result, new Date());
    assert.equal(tokens.kind, "ok");
    if (tokens.kind === "ok") {
      assert.equal(tokens.credential.accessToken, "synthetic-access");
      assert.ok(tokens.credential.expiresAt);
      assert.deepEqual(tokens.scopes, ["tasks:read", "projects:read"]);
    }
    assert.equal(calls, 1);
  }
});

test("Asana opaque offsets are passed once and returned URLs are excluded", async () => {
  const op = operation("tasks.list");
  const offset = "opaque/session?+=";
  const result = (await op.run({
    input: op.input.parse({ project_gid: gid, limit: 2, offset }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.equal(new URL(req.path, "https://app.asana.com").searchParams.get("offset"), offset);
        return response({
          data: [],
          next_page: {
            offset: "next opaque",
            path: "/different",
            uri: "https://evil.example/token",
          },
        });
      },
    },
  })) as Record<string, unknown>;
  assert.deepEqual(result.next_page, { offset: "next opaque" });
  assert.ok(!JSON.stringify(result).includes("evil.example"));
});

test("Asana reporting shapes preserve GID strings, custom field values and nested compact references", async () => {
  const op = operation("tasks.get");
  const data = {
    gid: "900719925474099312345",
    resource_type: "task",
    assignee: { gid: "user-gid", name: "Someone" },
    custom_fields: [
      {
        gid: "cf-gid",
        name: "Stage",
        resource_subtype: "enum",
        display_value: "Doing",
        enum_value: { gid: "enum-gid", name: "Doing" },
      },
    ],
    access_token: "must-not-return",
  };
  const result = (await op.run({
    input: { task_gid: gid },
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({ data });
      },
    },
  })) as { data: Record<string, unknown> };
  assert.equal(result.data.gid, data.gid);
  assert.deepEqual(result.data.custom_fields, data.custom_fields);
  assert.ok(!JSON.stringify(result).includes("must-not-return"));
});

for (const status of [400, 401, 403, 404, 429, 302]) {
  test(`Asana HTTP ${status} stays safe and is not retried`, async () => {
    const op = operation("tasks.create");
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              ...response({ errors: [{ message: "sensitive error" }] }, status),
              headers: [["Retry-After", "7"]],
            };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, status === 429 ? "asana-rate-limited" : "asana-http-error");
        assert.equal(error.retryAfterSeconds, status === 429 ? 7 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("Asana uncertain writes retain confirmed identities without replay", async () => {
  const create = operation("tasks.create");
  const result = (await create.run({
    input: create.input.parse(create.example),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({ data: { gid, resource_type: "project" } }, 201);
      },
    },
  })) as Record<string, unknown>;
  assert.equal(result.outcome, "unknown");
  assert.equal(result.gid, gid);
  assert.equal(result.httpStatus, 201);
  const update = operation("tasks.update");
  let calls = 0;
  const failed = (await update.run({
    input: update.input.parse(update.example),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        calls++;
        throw new Error("sensitive");
      },
    },
  })) as Record<string, unknown>;
  assert.equal(failed.outcome, "unknown");
  assert.equal(failed.gid, gid);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(failed).includes("sensitive"));
});

test("Asana rejects arbitrary transport, invalid pages and conflicting task dates", () => {
  for (const op of asanaProvider.operations)
    assert.equal(
      op.input.safeParse({
        ...(op.example as object),
        opt_fields: "access_token",
        host: "https://evil.example",
      }).success,
      false,
    );
  assert.equal(operation("workspaces.list").input.safeParse({ limit: 101 }).success, false);
  assert.equal(
    operation("tasks.update").input.safeParse({ task_gid: gid, changes: {} }).success,
    false,
  );
  assert.equal(
    operation("tasks.create").input.safeParse({
      workspace_gid: gid,
      name: "Task",
      due_on: "2026-01-01",
      due_at: "2026-01-01T00:00:00Z",
    }).success,
    false,
  );
});

test("Asana preserves a confirmed not-sent prerequisite error instead of inventing uncertain execution", async () => {
  const op = operation("tasks.create");
  const failure = new ServiceError(409, "not-connected", "Connect this definition first", {
    upstream: "not-sent",
  });
  await assert.rejects(
    op.run({
      input: op.input.parse(op.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          throw failure;
        },
      },
    }),
    (error) => error === failure,
  );
});
