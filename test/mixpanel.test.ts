import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { mixpanelProvider, mixpanelRegions } from "../src/extensions/mixpanel/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/mixpanel-service-account.json", import.meta.url),
    "utf8",
  ),
);
const parsed = validateDefinition(
  { ...template.definition, id: "mixpanel-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(parsed.errors, []);
const definition = { ...parsed.definition, version: 1, generation: 1 } as ConnectionDefinition;
const options = { region: "us", projectId: 12345, workspaceId: 67890 };
const registry = new Extensions({ providerPackages: [mixpanelProvider] });
function operation(name: string) {
  const resolved = registry.resolve(
    `mixpanel.${name}`,
    { contractMajor: 1, enabled: true, options },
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
const reports: Record<string, { path: string; result: unknown }> = {
  "insights.query": {
    path: "/insights",
    result: {
      computed_at: "2026-01-08T10:00:00.123456+00:00",
      date_range: {
        from_date: "2026-01-01T00:00:00-07:00",
        to_date: "2026-01-07T23:59:59.999000-07:00",
      },
      headers: ["$event"],
      series: { Signup: { "2026-01-01T00:00:00-07:00": 12.5 } },
      extra_metadata: { sampled: false },
    },
  },
  "retention.query": {
    path: "/retention",
    result: { "2026-01-01": { counts: [8, 5, 7], first: 10 } },
  },
  "events.counts": {
    path: "/events",
    result: {
      data: { series: ["2026-01-01", "2026-01-02"], values: { Signup: { "2026-01-02": 4 } } },
      legend_size: 1,
    },
  },
  "events.names": { path: "/events/names", result: ["Signup", "Return"] },
  "properties.top": { path: "/events/properties/top", result: { plan: { count: 12 } } },
  "properties.values": { path: "/events/properties/values", result: ["Basic", "Premium"] },
};
for (const descriptor of mixpanelProvider.operations) {
  test(`${descriptor.name} uses one current Query API request with bound project/data view`, async () => {
    const name = descriptor.name.slice("mixpanel.".length);
    const op = operation(name);
    const fixture = reports[name];
    assert.ok(fixture);
    let calls = 0;
    const result = (await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.host, "https://mixpanel.com/api/query");
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            `/api/query${fixture.path}`,
          );
          const query = new URL(req.path, "https://mixpanel.com").searchParams;
          assert.equal(query.get("project_id"), "12345");
          assert.equal(query.get("workspace_id"), "67890");
          assert.equal(query.has("username"), false);
          assert.equal(query.has("password"), false);
          assert.equal(
            req.headers?.some(([key]) => key.toLowerCase() === "authorization"),
            false,
          );
          if (name === "events.counts") {
            assert.deepEqual(JSON.parse(query.get("event") as string), ["Signup"]);
            assert.equal(query.get("format"), "json");
          }
          if (name === "insights.query") {
            assert.equal(query.get("bookmark_id"), "12345");
            assert.equal(query.has("from_date"), false);
          }
          return response(fixture.result);
        },
      },
    })) as { result: unknown; projectId: number; region: string; range?: unknown };
    assert.equal(calls, 1);
    assert.equal(result.projectId, 12345);
    assert.equal(result.region, "us");
    assert.deepEqual(result.result, fixture.result);
    if (name === "events.counts" || name === "retention.query")
      assert.deepEqual(result.range, { from_date: "2026-01-01", to_date: "2026-01-07" });
  });
}

test("Mixpanel service-account authentication is native HTTP Basic, not a project token", () => {
  assert.equal(definition.authentication.method, "static");
  assert.deepEqual(definition.apiHosts, ["https://mixpanel.com/api/query"]);
  const req = { target: "/insights", headers: [] as [string, string][] };
  placeCredential(req, definition.credentialPlacement, {
    input: {
      kind: "basic",
      username: "synthetic-service-user",
      password: "synthetic-service-secret",
    },
  });
  assert.deepEqual(req.headers, [
    [
      "authorization",
      `Basic ${Buffer.from("synthetic-service-user:synthetic-service-secret").toString("base64")}`,
    ],
  ]);
});

test("Mixpanel region selection is finite and cannot leave a saved residency base", () => {
  const op = operation("events.names");
  assert.equal(Object.keys(mixpanelRegions).length, 3);
  for (const [region, host] of Object.entries(mixpanelRegions)) {
    assert.ok(op.options.safeParse({ ...options, region }).success);
    if (region !== "us") assert.throws(() => destination(definition, "/events/names", host));
  }
  assert.equal(op.options.safeParse({ ...options, region: "https://evil.example" }).success, false);
  assert.equal(
    op.input.safeParse({ project_id: 999, host: "https://evil.example" }).success,
    false,
  );
});

test("Mixpanel expressions and event names stay in a single encoded query parameter", async () => {
  const op = operation("retention.query");
  const where = 'properties["plan"]=="A & B"';
  await op.run({
    input: op.input.parse({
      from_date: "2026-01-01",
      to_date: "2026-01-07",
      born_event: "Signup & purchase",
      where,
      interval: 2,
      unit: "week",
      unbounded_retention: true,
    }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const query = new URL(req.path, "https://mixpanel.com").searchParams;
        assert.equal(query.get("where"), where);
        assert.equal(query.get("born_event"), "Signup & purchase");
        assert.equal(query.get("interval"), "2");
        assert.equal(query.get("unit"), "week");
        assert.equal(query.get("unbounded_retention"), "true");
        return response(reports["retention.query"]?.result);
      },
    },
  });
});

for (const status of [400, 401, 403, 429, 302]) {
  test(`Mixpanel HTTP ${status} is safe and not retried`, async () => {
    const op = operation("events.names");
    let calls = 0;
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              ...response({ error: "sensitive details" }, status),
              headers: [["Retry-After", "11"]],
            };
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, status === 429 ? "mixpanel-rate-limited" : "mixpanel-http-error");
        assert.equal(error.retryAfterSeconds, status === 429 ? 11 : undefined);
        assert.ok(!error.message.includes("sensitive"));
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("Mixpanel HTTP200 provider refusals and malformed report envelopes fail explicitly", async () => {
  const op = operation("insights.query");
  for (const body of [{ error: "sensitive refusal" }, { series: [] }, ["NDJSON is not a report"]])
    await assert.rejects(
      op.run({
        input: op.input.parse(op.example),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response(body);
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        ["mixpanel-query-error", "mixpanel-invalid-response"].includes(error.code) &&
        !error.message.includes("sensitive"),
    );
});

test("Mixpanel report contracts preserve sparse dates, increasing retention counts and explicit limits", () => {
  assert.deepEqual(reports["retention.query"]?.result, {
    "2026-01-01": { counts: [8, 5, 7], first: 10 },
  });
  assert.equal(
    operation("properties.values").input.safeParse({ event: "Signup", name: "plan", limit: 256 })
      .success,
    false,
  );
  assert.equal(
    operation("events.counts").input.safeParse({
      from_date: "2026-01-08",
      to_date: "2026-01-01",
      events: ["Signup"],
    }).success,
    false,
  );
  assert.equal(
    operation("retention.query").input.safeParse({
      from_date: "2026-01-01",
      to_date: "2026-01-07",
      unit: "day",
      interval: 91,
    }).success,
    false,
  );
  assert.equal(
    operation("insights.query").input.safeParse({ bookmark_id: 1, from_date: "2026-01-01" })
      .success,
    false,
  );
});
