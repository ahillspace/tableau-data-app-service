import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import us from "../src/catalog/templates/segment.json" with { type: "json" };
import eu from "../src/catalog/templates/segment-eu.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { segmentProvider } from "../src/extensions/segment/operations.ts";

const operation = (name: string) => {
  const op = segmentProvider.operations.find((o) => o.name === `segment.${name}`);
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
    options: { region: "eu" },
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
test("Segment workspace-token templates and read descriptors install without ingestion", () => {
  assert.equal(loadCatalog([us, eu]).length, 2);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [segmentProvider] }));
  assert.equal(segmentProvider.operations.length, 12);
  for (const op of segmentProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(operation("sources.get").input.safeParse({ sourceId: ".." }).success, false);
  assert.equal(operation("sources.list").input.safeParse({ writeKey: "secret" }).success, false);
});
test("Segment fixed EU origin, explicit v1 and dotted pagination preserve opaque cursors", async () => {
  const result = await run(
    "sources.list",
    { count: 2, cursor: "opaque+/=" },
    {
      data: {
        sources: [
          {
            id: "source",
            enabled: true,
            writeKeys: ["secret"],
            settings: { password: "secret" },
            metadata: { id: "catalog", name: "JavaScript" },
          },
        ],
        pagination: { current: "opaque+/=", next: "next", totalEntries: 3 },
      },
    },
    (r) => {
      assert.equal(r.host, "https://eu1.api.segmentapis.com");
      assert.equal(r.method, "GET");
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.pathname, "/sources");
      assert.equal(u.searchParams.get("pagination.count"), "2");
      assert.equal(u.searchParams.get("pagination.cursor"), "opaque+/=");
      assert.equal(
        r.headers?.find(([k]) => k === "accept")?.[1],
        "application/vnd.segment.v1+json",
      );
    },
  );
  assert.equal((result as any).data.pagination.next, "next");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("Segment destination and warehouse resource versions exclude settings and credential references", async () => {
  assert.deepEqual(
    await run(
      "destinations.get",
      { destinationId: "dest" },
      {
        data: {
          destination: {
            id: "dest",
            sourceId: "source",
            enabled: true,
            settings: { apiKey: "secret" },
          },
        },
      },
    ),
    { data: { destination: { id: "dest", sourceId: "source", enabled: true } } },
  );
  const result = await run(
    "warehouses.get-v2",
    { warehouseId: "warehouse" },
    {
      data: {
        warehouse: {
          id: "warehouse",
          name: "Analytics",
          workspaceId: "workspace",
          enabled: true,
          credentialId: "secret",
          settings: { host: "secret" },
          createdAt: null,
        },
      },
    },
    (r) =>
      assert.equal(
        r.headers?.find(([k]) => k === "accept")?.[1],
        "application/vnd.segment.v2+json",
      ),
  );
  assert.equal((result as any).data.warehouse.name, "Analytics");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("Segment tracking rules retain JSON schema, versions and null terminal cursor", async () => {
  const schema = {
    type: "object",
    properties: { event: { const: "Checkout" } },
    required: ["event"],
  };
  const result = await run(
    "tracking-plans.rules",
    { trackingPlanId: "plan/id" },
    {
      data: {
        rules: [{ type: "TRACK", key: "Checkout", version: 2, jsonSchema: schema }],
        pagination: { current: "page", next: null },
      },
    },
    (r) => assert.match(r.path, /^\/tracking-plans\/plan%2Fid\/rules\?/),
  );
  assert.deepEqual((result as any).data.rules[0].jsonSchema, schema);
  assert.equal((result as any).data.pagination.next, null);
});
test("Segment permissions, rate limits and malformed envelopes fail without replay", async () => {
  await assert.rejects(run("tracking-plans.list", {}, { message: "secret" }, undefined, 403), {
    code: "segment-http-error",
    upstreamStatus: 403,
  });
  await assert.rejects(run("sources.list", {}, {}, undefined, 429, [["Retry-After", "8"]]), {
    code: "segment-rate-limited",
    retryAfterSeconds: 8,
  });
  await assert.rejects(run("sources.list", {}, { data: { sources: [] } }), {
    code: "segment-invalid-response",
  });
});
