import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type {
  ConnectionDefinition,
  OutgoingRequest,
  StoredCredential,
} from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { pagerdutyProvider } from "../src/extensions/pagerduty/operations.ts";
import { destination } from "../src/router/router.ts";

const load = (id: string) =>
  JSON.parse(readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"));
const template = load("pagerduty-api-token");
const checked = validateDefinition(
  { ...template.definition, id: "pd-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [pagerdutyProvider] });
const ref = { id: "PIJ90N7", type: "service_reference", summary: "App" };
const fixtures: Record<string, unknown> = {
  "services.list": {
    services: [
      {
        id: "PIJ90N7",
        name: "App",
        status: "active",
        integrations: [{ integration_key: "secret" }],
      },
    ],
    limit: 25,
    offset: 0,
    more: true,
  },
  "teams.list": {
    teams: [{ id: "PQ9K7I8", name: "Team" }],
    limit: 25,
    offset: 0,
    more: false,
    total: null,
  },
  "incidents.list": {
    incidents: [
      {
        id: "PT4KHLK",
        title: "Down",
        incident_number: 12,
        status: "resolved",
        created_at: "2026-01-01T00:00:00Z",
        service: ref,
        body: { private: "secret" },
      },
    ],
    limit: 25,
    offset: 0,
    more: false,
  },
  "incidents.logs.list": {
    log_entries: [
      {
        id: "Q02JTS",
        type: "trigger_log_entry",
        created_at: "2026-01-01T00:00:00Z",
        event_details: { private: "secret" },
      },
    ],
    limit: 25,
    offset: 0,
    more: false,
  },
  "analytics.incidents": {
    data: [
      {
        range_start: "2026-01-01T00:00:00",
        total_incident_count: 4,
        mean_seconds_to_resolve: null,
      },
    ],
    time_zone: "Etc/UTC",
    aggregate_unit: "day",
  },
};
function op(name: string) {
  const r = registry.resolve(
    `pagerduty.${name}`,
    { contractMajor: 1, enabled: true, options: {} },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
for (const d of pagerdutyProvider.operations)
  test(`${d.name} real registry/wire projection`, async () => {
    const name = d.name.slice(10);
    const o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.host, "https://api.pagerduty.com");
          assert.equal(req.method, name === "analytics.incidents" ? "POST" : "GET");
          assert.ok(
            req.headers?.some(
              ([k, v]) => k === "accept" && v === "application/vnd.pagerduty+json;version=2",
            ),
          );
          destination(definition, req.path, req.host);
          if (name === "analytics.incidents")
            assert.deepEqual(JSON.parse(req.body as string).filters.service_ids, ["PIJ90N7"]);
          return {
            status: 200,
            headers: [],
            body: Readable.from([JSON.stringify(fixtures[name])]),
          };
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("secret"), false);
    if (name === "services.list") assert.equal((result as { nextOffset: number }).nextOffset, 25);
  });
test("array filters use repeated bracket syntax; offset ceiling preserves blocked continuation", async () => {
  const o = op("incidents.list");
  const result = await o.run({
    input: o.input.parse({
      ...(o.example as object),
      service_ids: ["P1", "P2"],
      include: ["teams"],
      offset: 9975,
      limit: 25,
    }),
    options: o.options.parse({}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const q = new URL(req.path, "https://api.pagerduty.com").searchParams;
        assert.deepEqual(q.getAll("service_ids[]"), ["P1", "P2"]);
        assert.deepEqual(q.getAll("include[]"), ["teams"]);
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            JSON.stringify({ ...(fixtures["incidents.list"] as object), offset: 9975, more: true }),
          ]),
        };
      },
    },
  });
  assert.equal((result as { nextOffset: unknown }).nextOffset, null);
  assert.equal((result as { paginationBlocked: boolean }).paginationBlocked, true);
});
test("invalid identifiers, paging and unbounded ranges rejected", () => {
  assert.equal(op("teams.list").input.safeParse({ offset: 9999, limit: 2 }).success, false);
  assert.equal(
    op("incidents.logs.list").input.safeParse({ incidentId: "../private" }).success,
    false,
  );
  assert.equal(
    op("incidents.list").input.safeParse({
      since: "2026-01-01T00:00:00Z",
      until: "2027-01-01T00:00:00Z",
    }).success,
    false,
  );
  assert.equal(
    op("analytics.incidents").input.safeParse({
      filters: { created_at_start: "2026-01-01T00:00:00Z", created_at_end: "2026-01-08T00:00:00Z" },
    }).success,
    false,
  );
});
test("safe failures without retries", async () => {
  const o = op("teams.list");
  for (const [status, body, code] of [
    [200, {}, "pagerduty-invalid-response"],
    [403, { error: "secret" }, "pagerduty-http-error"],
    [429, { error: "secret" }, "pagerduty-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse({}),
        options: o.options.parse({}),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              status,
              headers: [["retry-after", "30"]],
              body: Readable.from([JSON.stringify(body)]),
            };
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("secret"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("exact region and separate native auth placement", () => {
  assert.throws(() => destination(definition, "/incidents", "https://api.eu.pagerduty.com"));
  for (const [id, expected] of [
    ["pagerduty-api-token", "Token token=fixture"],
    ["pagerduty-oauth-token", "Bearer fixture"],
  ]) {
    const t = load(id!);
    assert.deepEqual(
      validateDefinition({ ...t.definition, id: "fixture-id" }, { siteIds: new Set() }).errors,
      [],
    );
    const req = { method: "GET", target: "/incidents", headers: [] } as OutgoingRequest;
    placeCredential(req, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture" },
    } as StoredCredential);
    assert.equal(req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1], expected);
  }
});
