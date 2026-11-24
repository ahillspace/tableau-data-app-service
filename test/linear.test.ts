import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition, OutgoingRequest } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { linearProvider } from "../src/extensions/linear/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";

function definition(kind: "api-key" | "oauth"): ConnectionDefinition {
  const template = JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/linear-${kind}.json`, import.meta.url), "utf8"),
  );
  const checked = validateDefinition(
    { ...template.definition, id: `linear-${kind}` },
    { siteIds: new Set() },
  );
  assert.deepEqual(checked.errors, []);
  return { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
}
const extensions = new Extensions({ providerPackages: [linearProvider] });
const operation = (name: string) => {
  const result = extensions.resolve(
    name,
    { contractMajor: 1, enabled: true, options: {} },
    definition("api-key"),
  );
  assert.ok(result.ready, name);
  return result.installed.operation;
};
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});

// Typed analytics responses have dedicated valid-root fixtures in linear-analytics.test.ts.
for (const op of linearProvider.operations.filter(
  (op) =>
    ![
      "linear.issues.sla",
      "linear.issues.state-history",
      "linear.projects.health",
      "linear.issues.customer-requests",
    ].includes(op.name),
)) {
  test(`${op.name} is registered and sends one variable-based GraphQL request`, async () => {
    const installed = operation(op.name);
    let count = 0;
    const result = await installed.run({
      input: installed.input.parse(installed.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          count++;
          assert.equal(request.method, "POST");
          assert.equal(request.host, "https://api.linear.app");
          assert.equal(request.path, "/graphql");
          assert.equal(
            request.headers?.some(([name]) => /authorization|token/i.test(name)),
            false,
          );
          const body = JSON.parse(String(request.body));
          assert.deepEqual(body.variables, installed.input.parse(installed.example));
          assert.ok(/^(query|mutation) Tdas/.test(body.query));
          if (op.name.endsWith(".list"))
            assert.match(body.query, /pageInfo \{ hasNextPage endCursor \}/);
          return response({ data: { fixture: { id: "fixture" } } });
        },
      },
    });
    assert.equal(count, 1);
    assert.equal((result as { outcome: string }).outcome, "success");
    assert.ok(installed.output.safeParse(result).success);
  });
}

test("Linear credentials use raw API key Authorization and OAuth Bearer placement", () => {
  for (const [kind, expected] of [
    ["api-key", "synthetic-key"],
    ["oauth", "Bearer synthetic-key"],
  ] as const) {
    const d = definition(kind);
    const request: OutgoingRequest = {
      target: "/graphql",
      headers: [],
    };
    placeCredential(request, d.credentialPlacement, { accessToken: "synthetic-key" });
    assert.deepEqual(
      request.headers.map(([name, value]) => [name.toLowerCase(), value]),
      [["authorization", expected]],
    );
    assert.deepEqual(d.apiHosts, ["https://api.linear.app"]);
  }
});

test("Linear PKCE token and rotating refresh requests use client_id without a secret", async () => {
  const d = definition("oauth");
  assert.equal(d.authentication.method, "authorization_code");
  if (d.authentication.method !== "authorization_code") return;
  assert.equal(d.authentication.pkce, "S256");
  assert.equal(d.authentication.scopeParameter?.separator, ",");
  assert.deepEqual(d.scopes, ["read"]);
  for (const refresh of [false, true]) {
    let requests = 0;
    const outbound = {
      async request(url: URL, request: OutboundRequest) {
        requests++;
        assert.equal(url.href, "https://api.linear.app/oauth/token");
        const form = new URLSearchParams(String(request.body));
        assert.equal(form.get("client_id"), "YOUR_CLIENT_ID");
        assert.equal(form.has("client_secret"), false);
        assert.equal(form.get("grant_type"), refresh ? "refresh_token" : "authorization_code");
        assert.equal(
          request.headers.some(([name]) => name === "authorization"),
          false,
        );
        if (!refresh) assert.equal(form.get("code_verifier"), "synthetic-verifier");
        return response({
          access_token: "synthetic-access",
          refresh_token: "synthetic-replacement",
          expires_in: 86400,
          scope: "read",
        });
      },
    } as unknown as Outbound;
    const result = await tokenRequest(
      outbound,
      d,
      {},
      refresh
        ? { grant_type: "refresh_token", refresh_token: "synthetic-refresh" }
        : {
            grant_type: "authorization_code",
            code: "synthetic-code",
            redirect_uri: "https://service.example.invalid/v1/oauth/callback",
            code_verifier: "synthetic-verifier",
          },
      refresh,
      new Date(),
      AbortSignal.timeout(1000),
    );
    const tokens = readTokens(d.authentication.response, result, new Date());
    assert.equal(tokens.kind, "ok");
    if (tokens.kind === "ok") {
      assert.equal(tokens.credential.refreshToken, "synthetic-replacement");
      assert.equal(tokens.credential.accessToken, "synthetic-access");
    }
    assert.equal(requests, 1);
  }
});

for (const [status, wire, outcome] of [
  [
    200,
    {
      errors: [
        {
          message: "sensitive validation details",
          extensions: { code: "GRAPHQL_VALIDATION_FAILED", secret: "hidden" },
        },
      ],
    },
    "error",
  ],
  [
    200,
    {
      data: { viewer: { id: "U1" }, teams: null },
      errors: [{ message: "sensitive", path: ["teams"] }],
    },
    "partial",
  ],
  [400, { errors: [{ message: "sensitive", extensions: { code: "RATELIMITED" } }] }, "error"],
  [200, { data: { issueCreate: { success: false, issue: null } } }, "error"],
] as const) {
  test(`Linear preserves explicit ${outcome} outcome for HTTP ${status}`, async () => {
    const op = operation("linear.viewer");
    let calls = 0;
    const result = (await op.run({
      input: {},
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response(wire, status);
        },
      },
    })) as {
      outcome: string;
      httpStatus: number;
      data: unknown;
      errors: { message: string; code?: string }[];
    };
    assert.equal(result.outcome, outcome);
    assert.equal(result.httpStatus, status);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
    if (status === 400) assert.equal(result.errors[0]?.code, "RATELIMITED");
    if ("data" in wire) assert.deepEqual(result.data, wire.data);
    assert.equal(calls, 1);
  });
}

test("Linear HTTP 429 preserves Retry-After without retrying a mutation", async () => {
  const op = operation("linear.issues.create");
  let calls = 0;
  await assert.rejects(
    op.run({
      input: op.input.parse(op.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { ...response({ errors: [] }, 429), headers: [["Retry-After", "17"]] };
        },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.code, "linear-rate-limited");
      assert.equal(error.retryAfterSeconds, 17);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("Linear contracts reject unknown fields, empty updates and invalid pagination", () => {
  assert.equal(
    operation("linear.issues.update").input.safeParse({ id: "issue", input: {} }).success,
    false,
  );
  assert.equal(operation("linear.teams.list").input.safeParse({ first: 101 }).success, false);
  assert.equal(
    operation("linear.issues.create").input.safeParse({
      input: { teamId: "team", title: "Issue", token: "secret" },
    }).success,
    false,
  );
  assert.equal(
    operation("linear.issues.list").input.safeParse({
      first: 25,
      after: "opaque+/=",
      teamId: "team",
    }).success,
    true,
  );
});

test("Linear optional issue team filter is omitted or encoded as a GraphQL input variable", async () => {
  const op = operation("linear.issues.list");
  for (const teamId of [undefined, "team-fixture"]) {
    await op.run({
      input: op.input.parse({ first: 3, after: "next+/=", ...(teamId ? { teamId } : {}) }),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          const body = JSON.parse(String(request.body));
          assert.equal(body.variables.first, 3);
          assert.equal(body.variables.after, "next+/=");
          assert.equal("teamId" in body.variables, false);
          assert.deepEqual(
            body.variables.filter,
            teamId ? { team: { id: { eq: teamId } } } : undefined,
          );
          assert.ok(!body.query.includes("team-fixture"));
          return response({
            data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
          });
        },
      },
    });
  }
});

for (const [status, value, code] of [
  [200, {}, "linear-invalid-response"],
  [400, { data: { viewer: {} } }, "linear-invalid-response"],
  [403, {}, "linear-http-error"],
] as const) {
  test(`Linear rejects invalid envelope or HTTP ${status}`, async () => {
    const op = operation("linear.viewer");
    await assert.rejects(
      op.run({
        input: {},
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response(value, status);
          },
        },
      }),
      (error: unknown) => error instanceof ServiceError && error.code === code,
    );
  });
}
