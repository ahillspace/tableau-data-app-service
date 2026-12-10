import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { mulesoftProvider } from "../src/extensions/mulesoft/operations.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/mulesoft-monitoring.json", import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "metrics-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [mulesoftProvider] });
const resolved = registry.resolve(
  "mulesoft.monitoring.metrics.query",
  { contractMajor: 1, enabled: true, options: {} },
  definition,
);
assert.ok(resolved.ready);
const op = resolved.installed.operation;
const reply = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
test("typed AMQL fixes authority/time scope and returns validated pagination offset without following a link", async () => {
  let calls = 0;
  const data = [{ timestamp: 1767225600000, value: 12, "http.status_code_group": "2xx" }];
  const result = await op.run({
    input: op.input.parse({
      ...(op.example as object),
      metric: "mulesoft.api.summary",
      aggregate: "count",
      groupBy: "status",
      entityId: "123",
      limit: 10,
    }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        calls++;
        assert.equal(req.path, "/metrics:search?limit=10&offset=0");
        const query = JSON.parse(req.body as string).query;
        assert.match(
          query,
          /^select timestamp, count\("requests"\) as "value", "http.status_code_group"/,
        );
        assert.ok(query.includes("where timestamp between 1767225600000 and 1767229200000"));
        assert.ok(query.includes("\"sub_org.id\" = 'business-group-id'"));
        assert.ok(query.includes("\"api.instance.id\" = '123'"));
        assert.ok(query.endsWith("timeseries PT5M"));
        assert.ok(!query.includes(" limit "));
        return reply({
          data,
          metadata: {
            pagination: {
              next: "https://anypoint.mulesoft.com/observability/api/v1/metrics:search?offset=10&limit=10",
            },
          },
        });
      },
    },
  });
  assert.equal(calls, 1);
  assert.equal((result as { nextOffset: number }).nextOffset, 10);
  assert.deepEqual((result as { data: unknown }).data, data);
});
test("scope injection, measurement conflicts and granularity limits rejected", () => {
  for (const input of [
    { ...(op.example as object), organizationId: "id' OR true" },
    { ...(op.example as object), metric: "mulesoft.app.message", measurement: "requests" },
    { ...(op.example as object), groupBy: "status" },
    { ...(op.example as object), interval: "PT1M", endTime: 1767225600000 + 8 * 86400000 },
  ])
    assert.equal(op.input.safeParse(input).success, false);
});
test("missing pagination stays unknown and returned untrusted links fail safely", async () => {
  for (const next of [undefined, "https://untrusted.invalid/private?offset=10"]) {
    let calls = 0;
    const run = op.run({
      input: op.input.parse(op.example),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return reply(next ? { data: [], metadata: { pagination: { next } } } : { data: [] });
        },
      },
    });
    if (next)
      await assert.rejects(run, (e: unknown) => {
        assert.equal((e as { code: string }).code, "mulesoft-invalid-response");
        assert.equal(String(e).includes("untrusted"), false);
        return true;
      });
    else assert.equal(((await run) as { hasMore: unknown }).hasMore, null);
    assert.equal(calls, 1);
  }
});
test("MuleSoft metrics malformed/permission/throttle failures are explicit and single-attempt", async () => {
  for (const [status, body, code] of [
    [200, {}, "mulesoft-invalid-response"],
    [403, { message: "private" }, "mulesoft-http-error"],
    [429, { message: "private" }, "mulesoft-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return reply(body, status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("existing platform template does not silently acquire monitoring authority", () => {
  const platform = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/mulesoft-platform.json", import.meta.url),
      "utf8",
    ),
  );
  const p = validateDefinition(
    { ...platform.definition, id: "platform-fixture" },
    { siteIds: new Set() },
  );
  const result = registry.resolve(
    "mulesoft.monitoring.metrics.query",
    { contractMajor: 1, enabled: true, options: {} },
    { ...p.definition, version: 1, generation: 1 } as ConnectionDefinition,
  );
  assert.equal(result.ready, false);
});

test("Monitoring marks a provider continuation beyond the local offset range", async () => {
  const result = (await op.run({
    input: op.input.parse({ ...(op.example as object), offset: 1000000 }),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      request: async () =>
        reply({
          data: [],
          metadata: {
            pagination: {
              next: "https://anypoint.mulesoft.com/observability/api/v1/metrics:search?offset=1000001",
            },
          },
        }),
    },
  })) as { nextOffset: unknown; limitReached: boolean; hasMore: boolean };
  assert.equal(result.nextOffset, null);
  assert.equal(result.limitReached, true);
  assert.equal(result.hasMore, true);
});
