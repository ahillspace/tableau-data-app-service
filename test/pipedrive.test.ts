import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import token from "../src/catalog/templates/pipedrive.json" with { type: "json" };
import oauth from "../src/catalog/templates/pipedrive-oauth.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { pipedriveProvider } from "../src/extensions/pipedrive/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const operation = (name: string) =>
  pipedriveProvider.operations.find((o) => o.name === `pipedrive.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  const parsedInput = op.input.parse(input);
  let calls = 0;
  try {
    return await op.run({
      input: parsedInput,
      options: op.options.parse({ companyDomain: "example" }),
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
test("Pipedrive API token/OAuth templates and all seven contracts are discoverable", () => {
  loadCatalog([token, oauth]);
  new Extensions({ providerPackages: [pipedriveProvider] });
  assert.equal(pipedriveProvider.operations.length, 7);
  for (const op of pipedriveProvider.operations) op.input.parse(op.example);
  assert.deepEqual(token.definition.credentialPlacement, { kind: "header", name: "x-api-token" });
  assert.equal(oauth.definition.authentication.clientAuthentication.method, "client_secret_basic");
});
test("deal views send documented v2 filters and strip arbitrary custom/communication data", async () => {
  const result = await run(
    "deals.list",
    { pipeline_id: 3, status: ["won", "lost"], cursor: "opaque+next" },
    {
      success: true,
      data: [
        {
          id: 1,
          title: "Opportunity",
          value: 123.45,
          currency: "EUR",
          status: "won",
          owner_id: 2,
          org_id: 3,
          custom_fields: { secret: "x" },
          smart_bcc_email: "private",
        },
      ],
      additional_data: { next_cursor: "next" },
    },
    (r) => {
      assert.equal(r.host, "https://example.pipedrive.com/api/v2");
      assert.equal(r.method, "GET");
      const q = new URL(r.path, "https://example.pipedrive.com").searchParams;
      assert.equal(q.get("status"), "won,lost");
      assert.equal(q.get("cursor"), "opaque+next");
      assert.equal(q.get("pipeline_id"), "3");
      assert.equal(q.get("sort_by"), "id");
    },
  );
  assert.deepEqual(result, {
    data: [
      {
        id: 1,
        title: "Opportunity",
        value: 123.45,
        currency: "EUR",
        status: "won",
        owner_id: 2,
        org_id: 3,
      },
    ],
    nextCursor: "next",
  });
});
test("archive, pipeline and stage requests preserve stable IDs and pagination", async () => {
  for (const [name, input, record, path] of [
    ["deals.archived", {}, { id: 1, title: "Archived", is_archived: true }, "/deals/archived"],
    ["pipelines.list", {}, { id: 2, name: "Sales", order_nr: 0 }, "/pipelines"],
    ["stages.list", { pipeline_id: 2 }, { id: 3, name: "Qualified", pipeline_id: 2 }, "/stages"],
  ] as const) {
    const result = await run(
      name,
      input,
      { success: true, data: [record], additional_data: { next_cursor: null } },
      (r) => assert.equal(r.path.split("?")[0], path),
    );
    assert.deepEqual(result, { data: [record], nextCursor: null });
  }
  for (const [name, record] of [
    ["deals", { id: 1, title: "Deal" }],
    ["pipelines", { id: 1, name: "Sales" }],
    ["stages", { id: 1, name: "Won", pipeline_id: 2 }],
  ] as const)
    assert.deepEqual(
      await run(`${name}.get`, { id: 1 }, { success: true, data: record }, (r) =>
        assert.equal(r.path, `/${name}/1`),
      ),
      { data: record },
    );
});
test("API failures, incomplete paging, repeated cursors and throttling fail without replay", async () => {
  await assert.rejects(run("deals.list", {}, { success: false, error: "secret" }), {
    code: "pipedrive-api-error",
  });
  await assert.rejects(run("deals.list", {}, { success: true, data: [] }), {
    code: "pipedrive-invalid-response",
  });
  await assert.rejects(
    run(
      "deals.list",
      { cursor: "same" },
      { success: true, data: [], additional_data: { next_cursor: "same" } },
    ),
    { code: "pipedrive-invalid-response" },
  );
  await assert.rejects(run("deals.list", {}, "ignored", undefined, 429, [["Retry-After", "27"]]), {
    code: "pipedrive-rate-limited",
    retryAfterSeconds: 27,
  });
  await assert.rejects(run("deals.get", { id: 1 }, {}, undefined, 403), {
    code: "pipedrive-http-error",
    upstreamStatus: 403,
  });
});
test("tenant routing and transport credentials cannot be chosen by a viewer", () => {
  const op = operation("deals.list");
  for (const input of [
    { api_token: "secret" },
    { companyDomain: "other" },
    { url: "https://evil.test" },
    { limit: 501 },
    { status: ["pending"] },
  ])
    assert.equal(op.input.safeParse(input).success, false);
  for (const companyDomain of ["evil.test", "example/else", "x@evil", "example.pipedrive.com"])
    assert.equal(op.options.safeParse({ companyDomain }).success, false);
  assert.equal(
    op.input.safeParse({
      updated_since: "2026-11-02T00:00:00Z",
      updated_until: "2026-11-01T00:00:00Z",
    }).success,
    false,
  );
});

test("Pipedrive token custody uses x-api-token or confidential OAuth form exchange", async () => {
  const { placeCredential } = await import("../src/connections/placement.ts");
  const { tokenRequest, readTokens } = await import("../src/connections/protocol.ts");
  const request = {
    method: "GET",
    target: "/api/v2/deals",
    headers: [],
  } as unknown as import("../src/connections/types.ts").OutgoingRequest;
  placeCredential(
    request,
    { kind: "header", name: "x-api-token" },
    { input: { kind: "token", value: "synthetic-token" } },
  );
  assert.deepEqual(request.headers, [["x-api-token", "synthetic-token"]]);
  assert.equal(request.target, "/api/v2/deals");
  const definition = {
    ...oauth.definition,
    id: "crm",
  } as unknown as import("../src/connections/types.ts").ConnectionDefinition;
  const now = new Date("2026-11-24T00:00:00Z");
  let calls = 0;
  const outbound = {
    async request(url: URL, r: any) {
      calls++;
      assert.equal(String(url), "https://oauth.pipedrive.com/oauth/token");
      assert.ok(
        r.headers.some(
          ([k, v]: [string, string]) =>
            k === "authorization" &&
            v === `Basic ${Buffer.from("YOUR_CLIENT_ID:synthetic-secret").toString("base64")}`,
        ),
      );
      const q = new URLSearchParams(String(r.body));
      assert.equal(q.get("client_secret"), null);
      assert.equal(q.get("grant_type"), calls === 1 ? "authorization_code" : "refresh_token");
      return {
        status: 200,
        headers: [],
        body: Readable.from([
          JSON.stringify({
            access_token: "synthetic-access",
            refresh_token: "synthetic-refresh",
            expires_in: 3600,
            api_domain: "https://other.pipedrive.com",
          }),
        ]),
      };
    },
  } as unknown as import("../src/platform/outbound.ts").Outbound;
  for (const refresh of [false, true]) {
    const parameters = refresh
      ? { grant_type: "refresh_token", refresh_token: "synthetic-refresh" }
      : {
          grant_type: "authorization_code",
          code: "synthetic-code",
          redirect_uri: "https://service.test/v1/oauth/callback",
        };
    const result = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "synthetic-secret" },
      parameters,
      refresh,
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    const reading = readTokens(definition.authentication.response, result, now);
    assert.equal(reading.kind, "ok");
    if (reading.kind === "ok") {
      assert.equal(reading.credential.expiresAt, "2026-11-24T01:00:00.000Z");
      assert.equal(reading.credential.refreshToken, "synthetic-refresh");
    }
    assert.deepEqual(definition.apiHosts, ["https://YOUR_COMPANY.pipedrive.com/api/v2"]);
  }
  assert.equal(calls, 2);
});

test("Pipedrive deal time windows require whole seconds before either route sends", async () => {
  const body = { success: true, data: [], additional_data: { next_cursor: null } };
  for (const name of ["deals.list", "deals.archived"]) {
    for (const bound of ["updated_since", "updated_until"]) {
      for (const time of [
        "2026-02-01T12:02:00.000Z",
        "2026-02-01T12:02:00.125Z",
        "2026-02-01T13:02:00.125+01:00",
      ]) {
        let sends = 0;
        await assert.rejects(
          run(name, { [bound]: time }, body, () => {
            sends++;
          }),
          { name: "ZodError" },
        );
        assert.equal(sends, 0);
      }
      for (const time of ["2026-02-01T12:02:00Z", "2026-02-01T13:02:00+01:00"]) {
        await run(name, { [bound]: time }, body, (r) => {
          assert.equal(r.path.split("?")[0], name === "deals.list" ? "/deals" : "/deals/archived");
          const sent = new URL(r.path, "https://example.pipedrive.com").searchParams.get(bound);
          assert.equal(sent, time);
          assert.equal(Date.parse(sent!), Date.parse("2026-02-01T12:02:00Z"));
        });
      }
    }
    await run(
      name,
      { updated_since: "2026-02-01T13:02:00+01:00", updated_until: "2026-02-01T12:02:01Z" },
      body,
    );
    let sends = 0;
    await assert.rejects(
      run(
        name,
        { updated_since: "2026-02-01T12:02:01Z", updated_until: "2026-02-01T13:02:00+01:00" },
        body,
        () => {
          sends++;
        },
      ),
      { name: "ZodError" },
    );
    assert.equal(sends, 0);
  }
});
