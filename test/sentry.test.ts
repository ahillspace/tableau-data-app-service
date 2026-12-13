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
import { sentryProvider } from "../src/extensions/sentry/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { destination } from "../src/router/router.ts";
import { intakeFixture } from "./support/intake.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/sentry-auth-token.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "sentry-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [sentryProvider] });
const fixtures: Record<string, unknown> = {
  "projects.list": [{ id: "123", slug: "web", name: "Web", options: { secret: "private" } }],
  "teams.list": [{ id: "12", slug: "ops", name: "Ops", externalTeams: [{ secret: "private" }] }],
  "issues.list": [
    {
      id: "99",
      shortId: "WEB-1",
      title: "Error",
      level: "error",
      status: "unresolved",
      count: "12345678901234567",
      userCount: 2,
      firstSeen: "2026-01-01T00:00:00Z",
      lastSeen: "2026-01-07T00:00:00Z",
      assignedTo: { email: "private" },
    },
  ],
  "releases.list": [
    { version: "1.0.0", dateCreated: null, newGroups: 2, owner: { email: "private" } },
  ],
  "events.counts": {
    start: "2026-01-01T00:00:00Z",
    end: "2026-01-02T00:00:00Z",
    intervals: ["2026-01-01T00:00:00Z"],
    groups: [
      {
        by: { category: "error", outcome: "invalid" },
        totals: { "sum(quantity)": 5 },
        series: { "sum(quantity)": [5] },
      },
    ],
  },
};
function op(name: string) {
  const r = registry.resolve(
    `sentry.${name}`,
    { contractMajor: 1, enabled: true, options: { organization: "example-org" } },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
for (const descriptor of sentryProvider.operations)
  test(`${descriptor.name} registered template wire and safe projection`, async () => {
    const name = descriptor.name.slice(7);
    const o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({ organization: "example-org" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.host, "https://us.sentry.io/api/0");
          const url = destination(definition, req.path, req.host).url;
          assert.match(url.pathname, /^\/api\/0\/organizations\/example-org\//);
          assert.ok(url.pathname.endsWith("/"));
          if (name === "issues.list") assert.equal(url.searchParams.get("query"), "is:unresolved");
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
    assert.equal(JSON.stringify(result).includes("private"), false);
    if (name === "events.counts")
      assert.deepEqual((result as { result: unknown }).result, fixtures[name]);
  });
test("continuation uses opaque cursor only and repeated native selectors", async () => {
  const o = op("issues.list");
  const result = await o.run({
    input: o.input.parse({ project: ["1", "2"], environment: ["production"], query: "" }),
    options: o.options.parse({ organization: "example-org" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        const q = new URL(req.path, "https://us.sentry.io").searchParams;
        assert.deepEqual(q.getAll("project"), ["1", "2"]);
        assert.equal(q.get("query"), "");
        return {
          status: 200,
          headers: [
            [
              "Link",
              '<https://us.sentry.io/api/0/organizations/example-org/issues/?cursor=0%3A25%3A0>; rel="next"; results="true"',
            ],
          ],
          body: Readable.from([JSON.stringify(fixtures["issues.list"])]),
        };
      },
    },
  });
  assert.equal((result as { nextCursor: string }).nextCursor, "0:25:0");
  assert.equal((result as { hasMore: boolean }).hasMore, true);
});
test("unsafe next links and failure envelopes do not leak or retry", async () => {
  const o = op("teams.list");
  for (const [status, body, headers, code] of [
    [
      200,
      fixtures["teams.list"],
      [["link", '<https://untrusted.invalid/private?cursor=x>; rel="next"; results="true"']],
      "sentry-invalid-response",
    ],
    [200, {}, [], "sentry-invalid-response"],
    [403, { secret: "private" }, [], "sentry-http-error"],
    [429, { secret: "private" }, [["retry-after", "30"]], "sentry-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse({}),
        options: o.options.parse({ organization: "example-org" }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              status,
              headers: headers.map(([k, v]) => [k, v]),
              body: Readable.from([JSON.stringify(body)]),
            };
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
test("invalid org, cursor, page size and oversized period rejected", () => {
  const o = op("issues.list");
  assert.equal(o.options.safeParse({ organization: "../other" }).success, false);
  assert.equal(o.input.safeParse({ limit: 101 }).success, false);
  assert.equal(o.input.safeParse({ cursor: "x\r\n" }).success, false);
  assert.equal(o.input.safeParse({ statsPeriod: "999w" }).success, false);
});
test("Bearer custody and exact regional destination", () => {
  const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic" },
  } as StoredCredential);
  assert.deepEqual(req.headers, [["authorization", "Bearer synthetic"]]);
  assert.throws(() =>
    destination(definition, "/organizations/example-org/issues/", "https://de.sentry.io/api/0"),
  );
});

test("polling cursors are not reported as available pages", async () => {
  const o = op("issues.list");
  const result = await o.run({
    input: o.input.parse({}),
    options: o.options.parse({ organization: "example-org" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return {
          status: 200,
          headers: [
            [
              "Link",
              '<https://us.sentry.io/api/0/organizations/example-org/issues/?cursor=0:25:0>; rel="next"; results="false"',
            ],
          ],
          body: Readable.from([JSON.stringify(fixtures["issues.list"])]),
        };
      },
    },
  });
  assert.equal((result as { hasMore: boolean }).hasMore, false);
  assert.equal((result as { nextCursor: null }).nextCursor, null);
  assert.equal((result as { result: { count: string }[] }).result[0]!.count, "12345678901234567");
});

test("event counts enforce category and interval requirements before provider dispatch", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [sentryProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      ...template.definition,
      id: "sentry-counts",
      ownership: "shared",
      audience: [f.siteId],
      credential: { kind: "token", value: "synthetic-sentry" },
      operations: {
        "sentry.events.counts": {
          enabled: true,
          contractMajor: 1,
          options: { organization: "example-org" },
        },
      },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: URL[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "us.sentry.io") return original(url, init);
    sent.push(url);
    assert.ok(
      url.searchParams.has("category") || url.searchParams.getAll("groupBy").includes("category"),
    );
    assert.ok(["1h", "1d"].includes(url.searchParams.get("interval")!));
    return {
      status: 200,
      headers: [],
      body: Readable.from([JSON.stringify(fixtures["events.counts"])]),
    };
  });
  for (const input of [
    { groupBy: ["outcome"], statsPeriod: "7d" },
    { groupBy: ["category"], interval: "1w", statsPeriod: "7d" },
  ]) {
    const rejected = await f.call("/v1/capabilities/sentry-counts/sentry.events.counts", {
      bearer: f.app.bearer,
      body: { input },
    });
    assert.equal(rejected.status, 400, await rejected.clone().text());
    assert.equal((await rejected.json()).error.code, "invalid-request");
    assert.equal(sent.length, 0);
  }
  for (const interval of ["1h", "1d"]) {
    for (const selection of [
      { groupBy: ["category", "outcome"] },
      { groupBy: ["outcome"], category: "error" },
    ]) {
      const accepted = await f.call("/v1/capabilities/sentry-counts/sentry.events.counts", {
        bearer: f.app.bearer,
        body: { input: { ...selection, interval, statsPeriod: "7d" } },
      });
      assert.equal(accepted.status, 200, await accepted.clone().text());
      assert.equal(sent.at(-1)!.searchParams.get("statsPeriod"), "7d");
      assert.equal(sent.at(-1)!.searchParams.get("interval"), interval);
      assert.deepEqual(sent.at(-1)!.searchParams.getAll("groupBy"), selection.groupBy);
      assert.equal(
        sent.at(-1)!.searchParams.get("category"),
        "category" in selection ? selection.category : null,
      );
    }
  }
  assert.equal(sent.length, 4);
});
