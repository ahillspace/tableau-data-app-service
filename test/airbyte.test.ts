import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/airbyte-cloud.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { airbyteProvider } from "../src/extensions/airbyte/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const operation = (name: string) => {
  const op = airbyteProvider.operations.find((o) => o.name === `airbyte.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
test("Airbyte Cloud templates and descriptors use application credentials with short-lived mapped expiry", async () => {
  const catalog = loadCatalog([template]);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [airbyteProvider] }));
  assert.equal(airbyteProvider.operations.length, 11);
  for (const op of airbyteProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  const definition = catalog[0]?.definition;
  assert.ok(definition);
  const auth = definition.authentication;
  assert.ok(auth);
  assert.equal(auth.method, "client_credentials");
  if (auth.method !== "client_credentials") throw new Error("Expected client credentials");
  const reading = readTokens(
    auth.response,
    { status: 200, body: { access_token: "synthetic", expires_in: 180, token_type: "Bearer" } },
    new Date("2026-01-01T00:00:00Z"),
  );
  assert.equal(reading.kind, "ok");
  if (reading.kind === "ok") assert.equal(reading.credential.expiresAt, "2026-01-01T00:03:00.000Z");
  assert.equal(
    readTokens(auth.response, { status: 200, body: { access_token: "synthetic" } }, new Date())
      .kind,
    "error",
  );
});
test("Airbyte source reporting fixes secret-coordinate flags and removes all configuration", async () => {
  const result = await run(
    "sources.get",
    { sourceId: first },
    {
      sourceId: first,
      name: "Source",
      sourceType: "postgres",
      workspaceId: second,
      configuration: { password: "secret" },
      secretId: "secret",
    },
    (r) => {
      assert.equal(r.host, "https://api.airbyte.com/v1");
      assert.equal(r.method, "GET");
      assert.equal(r.path, `/sources/${first}?includeSecretCoordinates=false`);
    },
  );
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal((result as any).data.sourceId, first);
  assert.equal(
    operation("sources.get").input.safeParse({ sourceId: first, includeSecretCoordinates: true })
      .success,
    false,
  );
});
test("Airbyte pagination retains only validated next offset and repeats UUID array parameters", async () => {
  const result = await run(
    "sources.list",
    { workspaceIds: [first, second] },
    { data: [], next: "https://api.airbyte.com/v1/sources?offset=20&limit=20", previous: "secret" },
    (r) => {
      const url = new URL(r.path, "https://example.com");
      assert.deepEqual(url.searchParams.getAll("workspaceIds"), [first, second]);
    },
  );
  assert.deepEqual(result, { data: { data: [] }, nextOffset: 20 });
  for (const next of [
    "https://evil.example/v1/sources?offset=20",
    "https://secret@api.airbyte.com/v1/sources?offset=20",
    "https://api.airbyte.com/v1/jobs?offset=20",
    "https://api.airbyte.com/v1/sources?offset=0",
    "https://api.airbyte.com/v1/sources?offset=20&offset=40",
  ]) {
    await assert.rejects(run("sources.list", {}, { data: [], next }), {
      code: "airbyte-invalid-response",
    });
  }
});
test("Airbyte configured stream metadata excludes mapper expressions and status reasons", async () => {
  const result = await run(
    "connections.get",
    { connectionId: first },
    {
      connectionId: first,
      name: "Pipeline",
      sourceId: first,
      destinationId: second,
      workspaceId: first,
      status: "active",
      schedule: { scheduleType: "manual" },
      configurations: {
        streams: [
          {
            name: "orders",
            syncMode: "incremental_deduped_history",
            primaryKey: [["id"]],
            selectedFields: [{ fieldPath: ["amount"] }],
            mappers: [{ expression: "secret" }],
          },
        ],
      },
      statusReason: "secret",
    },
  );
  assert.equal((result as any).data.configurations.streams[0].primaryKey[0][0], "id");
  assert.ok(!JSON.stringify(result).includes("secret"));
  await run(
    "streams.properties",
    { sourceId: first },
    [
      {
        streamName: "orders",
        streamnamespace: "public",
        propertyFields: [["id"], ["amount"]],
        syncModes: ["incremental_append"],
      },
    ],
    (r) => {
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.searchParams.get("ignoreCache"), "false");
    },
  );
});
test("Airbyte job histories preserve stable numeric job identity, native metrics and current statuses", async () => {
  const result = await run(
    "jobs.list",
    { connectionId: first, status: "queued", jobType: "refresh", orderBy: "updatedAt|DESC" },
    {
      data: [
        {
          jobId: 123,
          status: "queued",
          jobType: "refresh",
          startTime: "2026-01-01T00:00:00Z",
          connectionId: first,
          rowsSynced: 0,
          bytesSynced: 5,
          duration: "PT1S",
        },
      ],
    },
  );
  assert.equal((result as any).data.data[0].jobId, 123);
  assert.equal((result as any).data.data[0].rowsSynced, 0);
  assert.equal(
    operation("jobs.list").input.safeParse({ connectionId: first, workspaceIds: [second] }).success,
    false,
  );
  assert.equal(operation("jobs.get").input.safeParse({ jobId: "9007199254740992" }).success, false);
  assert.equal(
    operation("jobs.list").input.safeParse({ orderBy: "arbitrary|DESC" }).success,
    false,
  );
});
test("Airbyte rate/permission and malformed responses do not replay or expose diagnostics", async () => {
  await assert.rejects(run("workspaces.list", {}, { detail: "secret" }, undefined, 403), {
    code: "airbyte-http-error",
    upstreamStatus: 403,
  });
  await assert.rejects(run("workspaces.list", {}, {}, undefined, 429, [["Retry-After", "5"]]), {
    code: "airbyte-rate-limited",
    retryAfterSeconds: 5,
  });
  await assert.rejects(run("sources.list", {}, { data: { sourceId: first } }), {
    code: "airbyte-invalid-response",
  });
});

test("Airbyte exchanges the current application grant through the shared form protocol", async () => {
  let calls = 0;
  const outbound = {
    async request(url: URL, request: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(url.href, "https://api.airbyte.com/v1/applications/token");
      assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)), {
        grant_type: "client_credentials",
        client_id: "YOUR_CLIENT_ID",
        client_secret: "synthetic-secret",
      });
      assert.match(
        request.headers.find(([k]) => k === "content-type")?.[1] ?? "",
        /^application\/x-www-form-urlencoded/,
      );
      return {
        status: 200,
        headers: [],
        body: Readable.from([
          JSON.stringify({ access_token: "synthetic", token_type: "Bearer", expires_in: 180 }),
        ]),
      };
    },
  } as unknown as Outbound;
  const result = await tokenRequest(
    outbound,
    { id: "airbyte", ...template.definition } as unknown as ConnectionDefinition,
    { clientSecret: "synthetic-secret" },
    { grant_type: "client_credentials" },
    false,
    new Date(),
    AbortSignal.timeout(1000),
  );
  assert.equal(calls, 1);
  assert.equal(result.status, 200);
});
