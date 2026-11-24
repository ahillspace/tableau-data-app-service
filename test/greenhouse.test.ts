import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/greenhouse.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { greenhouseProvider } from "../src/extensions/greenhouse/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const op = (name: string) =>
  greenhouseProvider.operations.find((operation) => operation.name === `greenhouse.${name}.list`)!;
const fixtures = [
  [
    "jobs",
    {
      id: 10,
      name: "Engineer",
      status: "open",
      department_id: 2,
      notes: "private",
      custom_fields: { salary: "private" },
    },
  ],
  [
    "openings",
    {
      id: 20,
      job_id: 10,
      open: true,
      target_start_on: "2027-01-01",
      application_id: null,
      custom_fields: { salary: "private" },
    },
  ],
  [
    "applications",
    {
      id: 30,
      job_id: 10,
      status: "in_process",
      stage_name: "Phone Screen",
      prospect: false,
      candidate_id: 999,
      answers: [{ answer: "private" }],
      location_address: "private",
    },
  ],
  [
    "job-interview-stages",
    { id: 40, job_id: 10, name: "Phone Screen", sort_order: 1, active: true, dwell_time_days: 7 },
  ],
  ["departments", { id: 2, name: "Engineering", parent_id: null, external_id: "eng" }],
  [
    "offices",
    {
      id: 3,
      name: "Remote",
      parent_id: null,
      location: "private",
      primary_in_house_contact_user_id: 99,
    },
  ],
] as const;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  headers: [string, string][] = [],
  status = 200,
  captures: ProviderRequest[] = [],
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(
        ["departments", "offices"].includes(name) ? {} : { jobIds: [10] },
      ),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Greenhouse v3 custom OAuth preset uses Basic client authentication and token expiry mapping", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [greenhouseProvider] });
  assert.equal(greenhouseProvider.operations.length, 6);
  assert.equal(template.definition.authentication.method, "client_credentials");
  assert.equal(
    template.definition.authentication.tokenEndpoint,
    "https://auth.greenhouse.io/token",
  );
  assert.equal(
    template.definition.authentication.clientAuthentication.method,
    "client_secret_basic",
  );
  assert.deepEqual(template.definition.authentication.response.mapping.expiresIn, ["expires_in"]);
  for (const operation of greenhouseProvider.operations) {
    operation.input.parse(operation.example);
    assert.equal(operation.input.safeParse({ cursor: "opaque", perPage: 50 }).success, false);
    assert.equal(operation.input.safeParse({ host: "https://evil.invalid" }).success, false);
  }
});
for (const [name, fixture] of fixtures)
  test(`${name} requests current v3 routes and projects recruiting-safe fields`, async () => {
    const captures: ProviderRequest[] = [];
    const result = (await run(name, [fixture], { perPage: 2 }, [], 200, captures)) as {
      data: object[];
      nextCursor: null;
    };
    const request = captures[0]!;
    assert.equal(request.host, "https://harvest.greenhouse.io/v3");
    assert.equal(request.method, "GET");
    const url = new URL(request.path, "https://example.invalid");
    assert.equal(url.pathname, `/${name.replaceAll("-", "_")}`);
    assert.equal(url.searchParams.get("per_page"), "2");
    assert.ok(url.searchParams.get("fields")?.includes("id"));
    if (!["departments", "offices"].includes(name))
      assert.equal(url.searchParams.get(name === "jobs" ? "ids" : "job_ids"), "10");
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.ok(!JSON.stringify(result).includes("candidate_id"));
    assert.equal(result.nextCursor, null);
  });
test("Greenhouse pagination extracts a same-resource token and sends cursor alone", async () => {
  const result = (await run("applications", [fixtures[2][1]], {}, [
    ["link", '<https://harvest.greenhouse.io/v3/applications?cursor=opaque%2B%2F%3D>; rel="next"'],
  ])) as { nextCursor: string };
  assert.equal(result.nextCursor, "opaque+/=");
  const captures: ProviderRequest[] = [];
  await run("applications", [], { cursor: result.nextCursor }, [], 200, captures);
  const query = new URL(captures[0]!.path, "https://example.invalid").searchParams;
  assert.equal(query.size, 1);
  assert.equal(query.get("cursor"), result.nextCursor);
  for (const value of [
    '<https://evil.invalid/v3/applications?cursor=x>; rel="next"',
    '<https://harvest.greenhouse.io/v3/jobs?cursor=x>; rel="next"',
    '<https://harvest.greenhouse.io/v3/applications?cursor=x&fields=salary>; rel="next"',
    '<https://harvest.greenhouse.io/v3/applications?cursor=x>; rel="next", <https://harvest.greenhouse.io/v3/applications?cursor=y>; rel="next"',
  ])
    await assert.rejects(run("applications", [], {}, [["link", value]]));
  await assert.rejects(
    run("applications", [], { cursor: "same" }, [
      ["link", '<https://harvest.greenhouse.io/v3/applications?cursor=same>; rel="next"'],
    ]),
  );
  await assert.rejects(
    run("applications", [{ ...fixtures[2][1], job_id: 99 }], { cursor: "other-job-cursor" }),
  );
});
test("Greenhouse permission and rate errors keep upstream status without raw candidate data or replay", async () => {
  for (const status of [401, 403, 422, 429])
    await assert.rejects(
      run("jobs", { message: "private" }, {}, [["retry-after", "9"]], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 9),
    );
});

test("Greenhouse standard token acquisition sends sealed client secret only to the fixed auth host", async () => {
  let calls = 0;
  const outbound = {
    async request(url: URL, init: { method: string; headers: [string, string][]; body?: unknown }) {
      calls++;
      assert.equal(url.href, "https://auth.greenhouse.io/token");
      assert.equal(init.method, "POST");
      const authorization = init.headers.find(
        ([name]) => name.toLowerCase() === "authorization",
      )?.[1];
      assert.equal(
        authorization,
        `Basic ${Buffer.from("YOUR_CLIENT_ID:synthetic-secret").toString("base64")}`,
      );
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get("grant_type"), "client_credentials");
      assert.equal(body.has("client_secret"), false);
      assert.equal(body.has("sub"), false);
      return {
        status: 200,
        headers: [],
        body: Readable.from([
          JSON.stringify({
            access_token: "synthetic-access",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        ]),
      };
    },
  } as unknown as Outbound;
  const definition = {
    id: "greenhouse",
    ...template.definition,
  } as unknown as ConnectionDefinition;
  const result = await tokenRequest(
    outbound,
    definition,
    { clientSecret: "synthetic-secret" },
    { grant_type: "client_credentials" },
    false,
    new Date(),
    AbortSignal.timeout(1000),
  );
  assert.equal(result.status, 200);
  assert.equal(calls, 1);
  assert.ok("response" in definition.authentication);
  const tokens = readTokens(
    definition.authentication.response,
    result,
    new Date("2026-11-24T00:00:00Z"),
  );
  assert.equal(tokens.kind, "ok");
  if (tokens.kind === "ok") assert.equal(tokens.credential.accessToken, "synthetic-access");
});
