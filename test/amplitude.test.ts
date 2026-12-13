import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { amplitudeProvider } from "../src/extensions/amplitude/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/amplitude-project.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "amplitude-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [amplitudeProvider] });
const fixtures: Record<string, unknown> = {
  "users.counts": {
    data: { series: [[1, null]], seriesMeta: ["US"], xValues: ["2026-01-01", "2026-01-02"] },
  },
  "events.segmentation": {
    data: {
      series: [[1]],
      seriesLabels: ["US"],
      seriesCollapsed: [[{ value: 1 }]],
      xValues: ["2026-01-01"],
    },
  },
  "retention.query": {
    data: {
      series: [
        {
          dates: ["Jan 1"],
          values: {
            "Jan 1": [
              { count: 3, outof: 3, incomplete: false },
              { count: 1, outof: 3, incomplete: true },
            ],
          },
          combined: [],
        },
      ],
      seriesMeta: [{ segmentIndex: 0, eventIndex: 0 }],
    },
  },
  "cohorts.list": {
    cohorts: [
      {
        id: "abc",
        name: "Recent",
        appId: 12,
        size: 3,
        owners: ["private@example.invalid"],
        definition: { private: true },
      },
    ],
  },
};
function get(name: string) {
  const resolved = registry.resolve(
    `amplitude.${name}`,
    { contractMajor: 1, enabled: true, options: { region: "us" } },
    definition,
  );
  assert.ok(resolved.ready);
  return resolved.installed.operation;
}
for (const descriptor of amplitudeProvider.operations) {
  test(`${descriptor.name} registered template wire and native result`, async () => {
    const name = descriptor.name.slice(10);
    const op = get(name);
    let calls = 0;
    const result = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.host, "https://amplitude.com/api");
          assert.match(destination(definition, req.path, req.host).url.pathname, /^\/api\/[23]\//);
          const query = new URL(req.path, "https://amplitude.com").searchParams;
          if (name === "events.segmentation")
            assert.deepEqual(JSON.parse(query.get("e")!), { event_type: "Signup" });
          assert.equal(
            req.headers?.some(([key]) => key === "authorization"),
            false,
          );
          return {
            status: 200,
            headers: [],
            body: Readable.from([JSON.stringify(fixtures[name])]),
          };
        },
      },
    });
    assert.equal(calls, 1);
    op.output.parse(result);
    if (name !== "cohorts.list")
      assert.deepEqual((result as { result: unknown }).result, fixtures[name]);
    if (name === "cohorts.list") assert.equal(JSON.stringify(result).includes("private"), false);
  });
}
test("invalid calendar dates, reversed and excessive ranges rejected", () => {
  const op = get("users.counts");
  for (const input of [
    { start: "20260230", end: "20260301" },
    { start: "20260107", end: "20260101" },
    { start: "20250101", end: "20260101" },
  ])
    assert.equal(op.input.safeParse(input).success, false);
});
test("malformed responses and HTTP errors fail without replay or leaking bodies", async () => {
  const op = get("users.counts");
  for (const [status, body, code] of [
    [200, {}, "amplitude-invalid-response"],
    [200, { error: "private" }, "amplitude-query-error"],
    [403, { secret: "private" }, "amplitude-http-error"],
    [429, { secret: "private" }, "amplitude-rate-limited"],
  ] as const) {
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
              status,
              headers: [["retry-after", "30"]],
              body: Readable.from([JSON.stringify(body)]),
            };
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        assert.equal(String(error).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("EU destination cannot use unchanged US definition", () => {
  assert.throws(() =>
    destination(definition, "/2/users", "https://analytics.eu.amplitude.com/api"),
  );
});
test("developer bearer template is independently valid", () => {
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/amplitude-developer-token.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: "developer-fixture" }, { siteIds: new Set() }).errors,
    [],
  );
  assert.deepEqual(t.definition.credentialPlacement, { kind: "bearer" });
  assert.deepEqual(t.definition.apiHosts, ["https://developer-api.amplitude.com/v1"]);
});

for (const descriptor of amplitudeProvider.operations) {
  test(`${descriptor.name} requires the selected regional project host at binding and discovery`, async () => {
    const developerTemplate = JSON.parse(
      readFileSync(
        new URL("../src/catalog/templates/amplitude-developer-token.json", import.meta.url),
        "utf8",
      ),
    );
    const developer = {
      ...developerTemplate.definition,
      id: "developer-fixture",
      version: 1,
      generation: 1,
    } as ConnectionDefinition;
    const eu = { ...definition, apiHosts: ["https://analytics.eu.amplitude.com/api"] };
    for (const [target, options, ready] of [
      [definition, {}, true],
      [definition, { region: "us" }, true],
      [eu, { region: "eu" }, true],
      [eu, {}, false],
      [definition, { region: "eu" }, false],
      [developer, {}, false],
      [developer, { region: "eu" }, false],
    ] as const) {
      const binding = { contractMajor: 1, enabled: true, options };
      const bound = { ...target, operations: { [descriptor.name]: binding } };
      const validated = registry.validateBindings(bound);
      assert.equal(validated.errors.length === 0, ready);
      const resolved = registry.resolve(descriptor.name, binding, bound);
      assert.equal(resolved.ready, ready);
      if (!resolved.ready) {
        assert.equal(resolved.reason, "definition-requirements");
        assert.deepEqual(registry.validateBindings(bound, bound.operations).errors, []);
        assert.deepEqual(
          registry.validateBindings({ ...bound, operations: {} }, bound.operations).errors,
          [],
        );
        continue;
      }
      let calls = 0;
      await resolved.installed.operation.run({
        input: descriptor.input.parse(descriptor.example),
        options: resolved.options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            calls++;
            const selected = destination(target, request.path, request.host);
            assert.equal(selected.url.origin + "/api", target.apiHosts[0]);
            return {
              status: 200,
              headers: [],
              body: Readable.from([JSON.stringify(fixtures[descriptor.name.slice(10)])]),
            };
          },
        },
      });
      assert.equal(calls, 1);
    }
    assert.equal(
      destination(developer, "/context", undefined).url.href,
      "https://developer-api.amplitude.com/v1/context",
    );
  });
}
