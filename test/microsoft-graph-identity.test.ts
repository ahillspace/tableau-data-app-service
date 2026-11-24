import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/microsoft-entra-reporting.json" with {
  type: "json",
};
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { microsoftgraphProvider } from "../src/extensions/microsoft-graph/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const op = (name: string) =>
  microsoftgraphProvider.operations.find((o) => o.name === `microsoft-graph.entra.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const o = op(name);
  let calls = 0;
  try {
    return await o.run({
      input: o.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls++;
          inspect?.(r);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const range = { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" };
test("Entra app-only template, six reporting operations and existing delegated boundaries", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [microsoftgraphProvider] });
  assert.equal(template.definition.authentication.method, "client_credentials");
  assert.deepEqual(template.definition.scopes, ["https://graph.microsoft.com/.default"]);
  const reporting = microsoftgraphProvider.operations.filter((o) =>
    o.name.startsWith("microsoft-graph.entra."),
  );
  assert.equal(reporting.length, 6);
  for (const o of reporting) {
    o.input.parse(o.example);
    assert.deepEqual(o.requirements?.authentication, ["authorization_code", "client_credentials"]);
  }
  assert.deepEqual(
    microsoftgraphProvider.operations.find((o) => o.name === "microsoft-graph.excel.rows.list")
      ?.requirements?.authentication,
    ["authorization_code"],
  );
});
test("directory counts use JSON $count and eventual consistency without counting one page", async () => {
  for (const resource of ["users", "groups"]) {
    assert.deepEqual(
      await run(
        `${resource}.count`,
        {},
        { "@odata.count": 999, value: [{ id: "1", mail: "private" }] },
        (r) => {
          const q = new URL(r.path, "https://graph.microsoft.com");
          assert.equal(q.pathname, `/${resource}`);
          assert.equal(q.searchParams.get("$count"), "true");
          assert.equal(q.searchParams.get("$top"), "1");
          assert.ok(r.headers?.some(([k, v]) => k === "ConsistencyLevel" && v === "eventual"));
        },
      ),
      { count: 999 },
    );
  }
});
test("directory projections preserve governance fields and omit addresses/credentials", async () => {
  assert.deepEqual(
    await run(
      "users.list",
      {},
      {
        value: [
          {
            id: "u",
            displayName: "Member",
            accountEnabled: true,
            mail: "private",
            passwordProfile: { password: "secret" },
          },
        ],
      },
      (r) => {
        assert.equal(r.host, "https://graph.microsoft.com/v1.0");
        assert.equal(r.method, "GET");
        assert.equal(
          new URL(r.path, "https://graph.microsoft.com").searchParams.get("$select"),
          "id,displayName,accountEnabled,userType,createdDateTime,department,jobTitle",
        );
      },
    ),
    { value: [{ id: "u", displayName: "Member", accountEnabled: true }], cursor: null },
  );
  assert.deepEqual(
    await run(
      "groups.list",
      {},
      { value: [{ id: "g", groupTypes: ["Unified"], securityEnabled: true, mail: "private" }] },
    ),
    { value: [{ id: "g", groupTypes: ["Unified"], securityEnabled: true }], cursor: null },
  );
});
test("sign-in normalization keeps error codes and strips reasons, IP, factors and policy details", async () => {
  assert.deepEqual(
    await run(
      "sign-ins.list",
      range,
      {
        value: [0, 50076].map((errorCode) => ({
          id: String(errorCode),
          createdDateTime: range.since,
          status: { errorCode, failureReason: "sensitive" },
          ipAddress: "private",
          userPrincipalName: "private",
          authenticationDetails: [{ secret: "x" }],
          appliedConditionalAccessPolicies: [{ id: "policy" }],
        })),
      },
      (r) => {
        const q = new URL(r.path, "https://graph.microsoft.com");
        assert.equal(q.pathname, "/auditLogs/signIns");
        assert.equal(
          q.searchParams.get("$filter"),
          `createdDateTime ge ${range.since} and createdDateTime le ${range.until}`,
        );
        assert.equal(q.searchParams.has("$select"), false);
      },
    ),
    {
      value: [
        {
          id: "0",
          createdDateTime: range.since,
          status: { errorCode: 0 },
          normalizedOutcome: "success",
        },
        {
          id: "50076",
          createdDateTime: range.since,
          status: { errorCode: 50076 },
          normalizedOutcome: "failure",
        },
      ],
      cursor: null,
    },
  );
});
test("audit projection drops modified values and arbitrary details", async () => {
  assert.deepEqual(
    await run(
      "directory-audits.list",
      range,
      {
        value: [
          {
            id: "a",
            activityDateTime: range.since,
            result: "success",
            initiatedBy: { user: { id: "u", userPrincipalName: "private", ipAddress: "private" } },
            targetResources: [
              { id: "g", type: "Group", modifiedProperties: [{ newValue: "secret" }] },
            ],
            additionalDetails: [{ key: "secret", value: "x" }],
            resultReason: "private",
          },
        ],
      },
      (r) => assert.ok(r.path.startsWith("/auditLogs/directoryAudits?")),
    ),
    {
      value: [
        {
          id: "a",
          activityDateTime: range.since,
          result: "success",
          initiatedBy: { user: { id: "u" } },
          targetResources: [{ id: "g", type: "Group" }],
        },
      ],
      cursor: null,
    },
  );
});
test("paging preserves query and rejects foreign or altered continuation", async () => {
  const query = new URLSearchParams({
    $select: "id,displayName,createdDateTime,groupTypes,securityEnabled,mailEnabled,visibility",
    $top: "100",
    $skiptoken: "opaque",
  });
  const cursor = `https://graph.microsoft.com/v1.0/groups?${query}`;
  assert.deepEqual(await run("groups.list", {}, { value: [], "@odata.nextLink": cursor }), {
    value: [],
    cursor,
  });
  await run("groups.list", { cursor }, { value: [] }, (r) =>
    assert.equal(r.path, `/groups?${query}`),
  );
  await assert.rejects(
    run(
      "groups.list",
      {},
      { value: [], "@odata.nextLink": cursor.replace("graph.microsoft.com", "evil.test") },
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    run(
      "groups.list",
      {},
      { value: [], "@odata.nextLink": cursor.replace("%24100", "%2499").replace("100", "99") },
    ),
    { code: "provider-invalid-response" },
  );
});
test("throttling/permissions/malformed data remain explicit with no replay", async () => {
  await assert.rejects(
    run("users.list", {}, "rate", undefined, 429, [["Retry-After", "42"]]),
    (e) => {
      assert.equal((e as any).code, "provider-rate-limited");
      assert.equal((e as any).retryAfterSeconds, 42);
      return true;
    },
  );
  await assert.rejects(run("users.list", {}, "denied", undefined, 403), {
    code: "provider-http-error",
    upstreamStatus: 403,
  });
  await assert.rejects(run("users.count", {}, { value: [] }), {
    code: "provider-invalid-response",
  });
  assert.equal(
    op("sign-ins.list").input.safeParse({ ...range, until: range.since }).success,
    false,
  );
  assert.equal(op("users.list").input.safeParse({ tenantId: "other" }).success, false);
});
test("app-only uses tenant-specific form token request and sealed secret", async () => {
  const definition = {
    ...template.definition,
    id: "entra",
    authentication: {
      ...template.definition.authentication,
      tokenEndpoint:
        "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/oauth2/v2.0/token",
    },
  } as unknown as ConnectionDefinition;
  let calls = 0;
  const outbound = {
    async request(url: URL, init: any) {
      calls++;
      assert.equal(
        String(url),
        definition.authentication.method === "client_credentials"
          ? definition.authentication.tokenEndpoint
          : "",
      );
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("grant_type"), "client_credentials");
      assert.equal(form.get("scope"), "https://graph.microsoft.com/.default");
      assert.equal(form.get("client_secret"), "synthetic-secret");
      return {
        status: 200,
        headers: [],
        body: Readable.from([
          JSON.stringify({
            access_token: "synthetic-access",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        ]),
      };
    },
  } as unknown as Outbound;
  const response = await tokenRequest(
    outbound,
    definition,
    { clientSecret: "synthetic-secret" },
    { grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" },
    false,
    new Date("2026-11-24T00:00:00Z"),
    AbortSignal.timeout(1000),
  );
  assert.ok(definition.authentication.method === "client_credentials");
  const tokens = readTokens(
    definition.authentication.response,
    response,
    new Date("2026-11-24T00:00:00Z"),
  );
  assert.equal(tokens.kind, "ok");
  if (tokens.kind === "ok") assert.equal(tokens.credential.accessToken, "synthetic-access");
  assert.equal(calls, 1);
});
