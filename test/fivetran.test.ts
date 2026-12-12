import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { z } from "zod";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/fivetran.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { fivetranProvider } from "../src/extensions/fivetran/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const operation = (name: string) => {
  const op = fivetranProvider.operations.find((o) => o.name === `fivetran.${name}`);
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
  return z.json().parse(op.output.parse(result));
}
test("Fivetran installs scoped Basic template and explicit read operations", () => {
  assert.equal(loadCatalog([template]).length, 1);
  assert.deepEqual(template.definition.credentialPlacement, { kind: "basic" });
  assert.doesNotThrow(() => new Extensions({ providerPackages: [fivetranProvider] }));
  assert.equal(fivetranProvider.operations.length, 9);
  for (const op of fivetranProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(operation("connections.list").input.safeParse({ token: "secret" }).success, false);
  assert.equal(
    operation("connections.get").input.safeParse({ connectionId: "../groups" }).success,
    false,
  );
  assert.equal(
    fivetranProvider.operations.some((o) => o.name.includes("trigger")),
    false,
  );
});
test("Fivetran current connections route pins version two and strips credential configurations", async () => {
  const result = await run(
    "connections.list",
    { group_id: "group", cursor: "opaque+/=" },
    {
      code: "Success",
      data: {
        items: [
          {
            id: "connection",
            service: "postgres",
            group_id: "group",
            paused: false,
            config: { password: "secret" },
            connect_card: { uri: "secret" },
            status: { sync_state: "syncing", tasks: [{ message: "secret" }] },
          },
        ],
        next_cursor: "next",
      },
    },
    (r) => {
      assert.equal(r.host, "https://api.fivetran.com/v1");
      assert.equal(r.method, "GET");
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.pathname, "/connections");
      assert.equal(u.searchParams.get("cursor"), "opaque+/=");
      assert.equal(u.searchParams.get("group_id"), "group");
      assert.equal(r.headers?.find(([k]) => k === "accept")?.[1], "application/json;version=2");
    },
  );
  assert.equal((result as any).data.items[0].status.sync_state, "syncing");
  assert.equal((result as any).data.next_cursor, "next");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("Fivetran history preserves failures, unfinished times and native megabyte volumes", async () => {
  const result = await run(
    "connections.sync-history",
    { connectionId: "conn", start_time: "2026-11-23T00:00:00Z", end_time: "2026-11-24T00:00:00Z" },
    {
      code: "Success",
      data: {
        items: [
          {
            sync_id: "sync",
            status: "FAILURE",
            start: "2026-11-23T00:00:00Z",
            end: null,
            reason: "secret",
            stages: { extract: { volume: 12.5 }, load: { volume: null } },
          },
        ],
      },
    },
  );
  assert.equal((result as any).data.items[0].status, "FAILURE");
  assert.equal((result as any).data.items[0].stages.extract.volume, 12.5);
  assert.equal((result as any).data.items[0].end, null);
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(
    operation("connections.sync-history").input.safeParse({
      connectionId: "c",
      start_time: "2026-01-01T00:00:00Z",
      end_time: "2026-01-09T00:00:00Z",
    }).success,
    false,
  );
});
test("Fivetran schema keys retain source identity and encode exact schema/table names", async () => {
  const result = await run(
    "connections.schemas",
    { connectionId: "c" },
    {
      code: "Success",
      data: {
        schemas: {
          "Case/Sensitive": {
            enabled: true,
            name_in_destination: "case_sensitive",
            tables: {
              orders: {
                enabled: true,
                columns: { email: { hashed: true, enabled: false, is_primary_key: false } },
                row_filter: { value: "secret" },
              },
            },
          },
        },
      },
    },
  );
  assert.equal(
    (result as any).data.schemas["Case/Sensitive"].tables.orders.columns.email.hashed,
    true,
  );
  assert.ok(!JSON.stringify(result).includes("secret"));
  await run(
    "connections.columns",
    { connectionId: "c", schema: "Case/Sensitive", table: "order detail" },
    { code: "Success", data: { columns: {} } },
    (r) =>
      assert.equal(r.path, "/connections/c/schemas/Case%2FSensitive/tables/order%20detail/columns"),
  );
});
test("Fivetran destination metadata excludes warehouse credentials and operational endpoints", async () => {
  const result = await run(
    "destinations.get",
    { destinationId: "g" },
    {
      code: "Success",
      data: {
        id: "g",
        service: "snowflake",
        region: "GCP_US_EAST4",
        config: { host: "private", password: "secret" },
      },
    },
  );
  assert.deepEqual(result, {
    code: "Success",
    data: { id: "g", service: "snowflake", region: "GCP_US_EAST4" },
  });
});
test("Fivetran invalid envelopes and permission/rate errors fail without replay", async () => {
  await assert.rejects(run("groups.list", {}, { code: "Failure", data: { items: [] } }), {
    code: "fivetran-invalid-response",
  });
  await assert.rejects(run("groups.list", {}, { message: "secret" }, undefined, 403), {
    code: "fivetran-http-error",
    upstreamStatus: 403,
  });
  await assert.rejects(run("groups.list", {}, {}, undefined, 429, [["Retry-After", "60"]]), {
    code: "fivetran-rate-limited",
    retryAfterSeconds: 60,
  });
});

test("Fivetran connection reads preserve nullable schedule metadata", async () => {
  for (const schedule of [
    { sync_frequency: 60, daily_sync_time: null },
    { sync_frequency: null, daily_sync_time: null },
    { sync_frequency: 1440, daily_sync_time: "14:00" },
    {},
  ]) {
    const connection = { id: "conn", ...schedule };
    assert.deepEqual(
      await run("connections.get", { connectionId: "conn" }, { code: "Success", data: connection }),
      { code: "Success", data: connection },
    );
    assert.deepEqual(
      await run("connections.list", {}, { code: "Success", data: { items: [connection] } }),
      { code: "Success", data: { items: [connection] } },
    );
  }
  for (const schedule of [{ sync_frequency: "60" }, { daily_sync_time: 14 }]) {
    await assert.rejects(
      run(
        "connections.get",
        { connectionId: "conn" },
        { code: "Success", data: { id: "conn", ...schedule } },
      ),
      { code: "fivetran-invalid-response" },
    );
  }
});
