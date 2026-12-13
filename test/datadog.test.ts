import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { datadogProvider, datadogSites } from "../src/extensions/datadog/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/datadog-api-keys.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "datadog-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [datadogProvider] });
function operation(name: string) {
  const resolved = registry.resolve(
    `datadog.${name}`,
    { contractMajor: 1, enabled: true, options: { site: "us1" } },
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
const range = { from: 1760000000000, to: 1760000300000 };
const fixtures: Record<string, { method: string; path: string; body: unknown }> = {
  "metrics.query": {
    method: "POST",
    path: "/v2/query/timeseries",
    body: {
      data: {
        type: "timeseries_response",
        attributes: {
          series: [{ query_index: 0, group_tags: ["host:fixture"] }],
          times: [range.from, range.to],
          values: [[1, null]],
        },
      },
    },
  },
  "dashboards.list": {
    method: "GET",
    path: "/v1/dashboard",
    body: {
      dashboards: [
        {
          id: "fixture-id",
          title: "Fixture",
          widgets: [{ secret: "must-not-return" }],
          description: "must-not-return",
        },
      ],
    },
  },
  "monitors.search": {
    method: "GET",
    path: "/v1/monitor/search",
    body: {
      metadata: { page: 0, page_count: 1, per_page: 25, total_count: 1 },
      monitors: [
        {
          id: 1,
          name: "Fixture",
          status: "Alert",
          query: "must-not-return",
          message: "must-not-return",
          options: { secret: "must-not-return" },
          notifications: [{ email: "must-not-return" }],
        },
      ],
    },
  },
  "logs.search": {
    method: "POST",
    path: "/v2/logs/events/search",
    body: {
      data: [
        {
          id: "fixture-log",
          type: "log",
          attributes: {
            timestamp: "2026-01-01T00:00:00Z",
            host: "fixture",
            service: "example",
            status: "info",
            message: "must-not-return",
            attributes: { token: "must-not-return" },
          },
        },
      ],
      meta: { status: "done", page: { after: "opaque+/cursor" } },
      links: { next: "https://evil.example/must-not-return" },
    },
  },
  "logs.aggregate": {
    method: "POST",
    path: "/v2/logs/analytics/aggregate",
    body: {
      data: {
        buckets: [
          {
            by: { service: "example" },
            computes: { c0: 3, c1: [{ time: "2026-01-01T00:00:00Z", value: 3 }] },
          },
        ],
      },
      meta: { status: "done" },
    },
  },
  "events.search": {
    method: "GET",
    path: "/v2/events",
    body: {
      data: [
        {
          id: "fixture-event",
          type: "event",
          attributes: {
            timestamp: "2026-01-01T00:00:00Z",
            message: "must-not-return",
            attributes: {
              service: "example",
              title: "Fixture event",
              monitor: { query: "must-not-return" },
              secret: "must-not-return",
            },
          },
        },
      ],
      meta: { status: "done" },
    },
  },
};
for (const descriptor of datadogProvider.operations) {
  test(`${descriptor.name} uses its documented reporting route and projects safe metadata`, async () => {
    const name = descriptor.name.slice("datadog.".length);
    const op = operation(name);
    const fixture = fixtures[name];
    assert.ok(fixture);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.host, "https://api.datadoghq.com/api");
          assert.equal(destination(definition, req.path, req.host).url.host, "api.datadoghq.com");
          assert.equal(req.path.split("?")[0], fixture.path);
          assert.equal(req.method, fixture.method);
          assert.equal(
            req.headers?.some(([key]) => /authorization|api-key|application-key/i.test(key)),
            false,
          );
          if (name === "metrics.query") {
            const body = JSON.parse(String(req.body));
            assert.equal(body.data.type, "timeseries_request");
            assert.equal(body.data.attributes.from, range.from);
            assert.equal(body.data.attributes.to, range.to);
            assert.deepEqual(body.data.attributes.queries, [
              { data_source: "metrics", name: "a", query: "avg:system.cpu.user{*}" },
            ]);
            assert.deepEqual(body.data.attributes.formulas, [{ formula: "a" }]);
          }
          return response(fixture.body);
        },
      },
    })) as Record<string, unknown>;
    assert.equal(calls, 1);
    assert.equal(result.outcome, "success");
    assert.ok(op.output.safeParse(result).success);
    assert.ok(!JSON.stringify(result).includes("must-not-return"));
  });
}

test("Datadog API/application keys use two native headers without HTTP Basic or Bearer", () => {
  assert.equal(definition.authentication.method, "static");
  assert.deepEqual(definition.apiHosts, ["https://api.datadoghq.com/api"]);
  const req = { target: "/v2/query/timeseries", headers: [] as [string, string][] };
  placeCredential(req, definition.credentialPlacement, {
    input: { kind: "basic", username: "synthetic-api-key", password: "synthetic-app-key" },
  });
  assert.deepEqual(req.headers, [
    ["DD-API-KEY", "synthetic-api-key"],
    ["DD-APPLICATION-KEY", "synthetic-app-key"],
  ]);
  assert.equal(
    req.headers.some(([key]) => key.toLowerCase() === "authorization"),
    false,
  );
});

test("Datadog site options are finite concrete hosts and cannot escape the saved US1 boundary", () => {
  const op = operation("metrics.query");
  assert.equal(Object.keys(datadogSites).length, 9);
  for (const [site, origin] of Object.entries(datadogSites)) {
    assert.ok(op.options.safeParse({ site }).success);
    assert.ok(origin.startsWith("https://api."));
    if (site !== "us1")
      assert.throws(() => destination(definition, "/v2/query/timeseries", `${origin}/api`));
  }
  assert.equal(op.options.safeParse({ site: "https://evil.example" }).success, false);
  assert.equal(
    op.input.safeParse({ ...(op.example as object), host: "https://evil.example" }).success,
    false,
  );
});

test("Datadog search cursors are opaque and query ranges remain milliseconds", async () => {
  const logs = operation("logs.search");
  const cursor = "opaque/session?+=";
  const result = (await logs.run({
    input: logs.input.parse({ ...range, query: "service:a & status:error", cursor, limit: 3 }),
    options: logs.options.parse({}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const body = JSON.parse(String(req.body));
        assert.deepEqual(body.page, { limit: 3, cursor });
        assert.equal(body.filter.from, String(range.from));
        assert.equal(body.filter.to, String(range.to));
        assert.equal(body.filter.query, "service:a & status:error");
        return response(fixtures["logs.search"]?.body);
      },
    },
  })) as { meta: { page: { after: string } } };
  assert.equal(result.meta.page.after, "opaque+/cursor");
  const events = operation("events.search");
  await events.run({
    input: events.input.parse({ ...range, query: "source:test & foo", cursor, limit: 3 }),
    options: events.options.parse({}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const query = new URL(req.path, "https://api.datadoghq.com").searchParams;
        assert.equal(query.get("page[cursor]"), cursor);
        assert.equal(query.get("filter[from]"), String(range.from));
        assert.equal(query.get("filter[query]"), "source:test & foo");
        return response(fixtures["events.search"]?.body);
      },
    },
  });
});

for (const meta of [
  {
    status: "done",
    warnings: [{ code: "unknown_index", detail: "sensitive details", title: "sensitive title" }],
  },
  { status: "timeout" },
  { status: "done", warnings: { invalid: "sensitive" } },
]) {
  test("Datadog partial warnings/status are explicit without raw diagnostic text", async () => {
    const op = operation("logs.aggregate");
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ ...(fixtures["logs.aggregate"]?.body as object), meta });
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, "partial");
    assert.ok(Array.isArray(result.warnings) && result.warnings.length > 0);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
  });
}

test("Datadog metrics retains null values and rejects misaligned timeseries", async () => {
  const op = operation("metrics.query");
  for (const invalid of [false, true]) {
    const fixture = structuredClone(fixtures["metrics.query"]?.body) as {
      data: { attributes: { values: unknown } };
    };
    if (invalid) fixture.data.attributes.values = [[1]];
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response(fixture);
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, invalid ? "failed" : "success");
    if (!invalid) assert.ok(JSON.stringify(result).includes("null"));
  }
});

test("Datadog metric units preserve missing secondary units without relaxing timeseries validation", async () => {
  const op = operation("metrics.query");
  const unit = { name: "percent", family: "percentage", scale_factor: 1 };
  for (const sample of [
    { unit: undefined, invalid: false },
    { unit: null, invalid: false },
    { unit: [unit], invalid: false },
    { unit: [unit, null], invalid: false },
    { unit: [unit, 7], invalid: true },
    { unit: [{ name: 7 }, null], invalid: true },
    { unit: [unit, null], invalid: true, values: [[1]] },
  ]) {
    const fixture = structuredClone(fixtures["metrics.query"]?.body) as {
      data: { attributes: { series: { unit?: unknown }[]; values: unknown } };
    };
    fixture.data.attributes.series = [sample.unit === undefined ? {} : { unit: sample.unit }];
    if (sample.values) fixture.data.attributes.values = sample.values;
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response(fixture);
        },
      },
    })) as { outcome: string; result?: { data: { attributes: { series: unknown[] } } } };
    assert.equal(result.outcome, sample.invalid ? "failed" : "success", JSON.stringify(sample));
    assert.ok(op.output.safeParse(result).success);
    if (sample.invalid) assert.equal(result.result, undefined);
    else assert.deepEqual(result.result?.data.attributes.series, fixture.data.attributes.series);
  }
});

test("Datadog event pages preserve absent, null and integer monitor IDs", async () => {
  const op = operation("events.search");
  for (const invalid of [undefined, "7", 1.5, {}]) {
    const monitorIds = [undefined, null, 7, ...(invalid === undefined ? [] : [invalid])];
    const data = monitorIds.map((monitorId, index) => ({
      id: `event-${index}`,
      type: "event",
      attributes: {
        timestamp: "2026-01-01T00:00:00Z",
        message: "must-not-return",
        attributes: {
          title: "Event",
          ...(monitorId === undefined ? {} : { monitor_id: monitorId }),
          custom: "must-not-return",
          monitor: { query: "must-not-return" },
        },
      },
    }));
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ data, meta: { status: "done", page: { after: "next-events" } } });
        },
      },
    })) as { outcome: string; result?: { data: unknown[] }; meta: { page: { after: string } } };
    assert.equal(result.outcome, invalid === undefined ? "success" : "failed");
    assert.ok(op.output.safeParse(result).success);
    assert.equal(result.meta.page.after, "next-events");
    if (invalid === undefined) {
      assert.deepEqual(
        result.result?.data,
        monitorIds.map((monitorId, index) => ({
          id: `event-${index}`,
          type: "event",
          attributes: {
            timestamp: "2026-01-01T00:00:00Z",
            attributes: {
              title: "Event",
              ...(monitorId === undefined ? {} : { monitor_id: monitorId }),
            },
          },
        })),
      );
    } else assert.equal(result.result, undefined);
    assert.ok(!JSON.stringify(result).includes("must-not-return"));
  }
});

test("Datadog event envelope metadata stays distinct from nested event metadata", async () => {
  const op = operation("events.search");
  const outer = { host: "outer-host", service: "outer-service", status: "warn" };
  const inner = { hostname: "inner-host", service: "inner-service", status: "ok" };
  const summaries = [
    { ...outer, attributes: { title: "Envelope only" } },
    { attributes: { title: "Nested only", ...inner } },
    { ...outer, attributes: { title: "Both levels", ...inner } },
    { timestamp: "2026-01-01T00:00:00Z" },
  ].map((attributes, index) => ({ id: `event-${index}`, type: "event", attributes }));
  for (const malformed of [undefined, "host", "service", "status"]) {
    const data = summaries.map((event) => ({
      ...event,
      attributes: {
        ...event.attributes,
        ...(malformed ? { [malformed]: 7 } : {}),
        message: "must-not-return",
        custom: "must-not-return",
        ...(event.attributes.attributes
          ? {
              attributes: {
                ...event.attributes.attributes,
                message: "must-not-return",
                custom: "must-not-return",
                monitor: { query: "must-not-return" },
              },
            }
          : {}),
      },
    }));
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ data, meta: { status: "done", page: { after: "more-events" } } });
        },
      },
    })) as { outcome: string; result?: { data: unknown[] }; meta: { page: { after: string } } };
    assert.equal(result.outcome, malformed ? "failed" : "success");
    assert.ok(op.output.safeParse(result).success);
    assert.equal(result.meta.page.after, "more-events");
    if (malformed) assert.equal(result.result, undefined);
    else assert.deepEqual(result.result?.data, summaries);
    assert.ok(!JSON.stringify(result).includes("must-not-return"));
  }
});

test("Datadog HTTP200 query errors cannot become an unqualified success", async () => {
  const op = operation("metrics.query");
  for (const data of [fixtures["metrics.query"]?.body, {}]) {
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ ...(data as object), errors: "sensitive query details" });
        },
      },
    })) as Record<string, unknown>;
    assert.equal(result.outcome, data === fixtures["metrics.query"]?.body ? "partial" : "failed");
    assert.ok(!JSON.stringify(result).includes("sensitive"));
  }
});

for (const status of [400, 403, 429, 302]) {
  test(`Datadog HTTP ${status} is safe and never retried`, async () => {
    const op = operation("metrics.query");
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: op.options.parse({}),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              ...response({ errors: ["sensitive error"] }, status),
              headers: [["Retry-After", "10"]],
            };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, status === 429 ? "datadog-rate-limited" : "datadog-http-error");
        assert.equal(error.retryAfterSeconds, status === 429 ? 10 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("Datadog rejects invalid timestamp ranges, excessive pages and metricless aggregations", () => {
  assert.equal(
    operation("metrics.query").input.safeParse({ ...range, from: range.to, query: "avg:metric{*}" })
      .success,
    false,
  );
  assert.equal(
    operation("logs.search").input.safeParse({ ...range, query: "*", limit: 101 }).success,
    false,
  );
  assert.equal(
    operation("logs.aggregate").input.safeParse({
      ...range,
      query: "*",
      compute: [{ aggregation: "avg" }],
    }).success,
    false,
  );
});
