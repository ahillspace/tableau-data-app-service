import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { honeycombProvider, honeycombRegions } from "../src/extensions/honeycomb/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [honeycombProvider] });
const options = { dataset: "business", columns: ["duration_ms"], breakdowns: ["service.name"] };
const query = {
  id: "query123",
  calculations: [{ op: "COUNT" }],
  breakdowns: [],
  time_range: 3600,
  limit: 100,
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const region of ["us", "eu"] as const)
  for (const descriptor of honeycombProvider.operations)
    test(`${region} ${descriptor.name} real template lifecycle`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(
            `../src/catalog/templates/honeycomb-${region}-configuration-key.json`,
            import.meta.url,
          ),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: `hc-${region}` },
        { siteIds: new Set() },
      );
      assert.deepEqual(checked.errors, []);
      const definition = {
        ...checked.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition;
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options: { ...options, region } },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      let calls = 0;
      const value = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse({ ...options, region }),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            calls++;
            assert.equal(
              destination(definition, req.path, req.host).url.origin,
              new URL(honeycombRegions[region]).origin,
            );
            if (req.method === "GET" && req.path.startsWith("/queries")) return response(query);
            if (descriptor.name.endsWith("queries.create")) {
              assert.equal(req.path, "/queries/business");
              return response(query);
            }
            if (descriptor.name.endsWith("results.create")) {
              assert.equal(req.path, "/query_results/business");
              assert.deepEqual(JSON.parse(req.body as string), {
                query_id: "query123",
                disable_series: true,
                disable_total_by_aggregate: true,
                disable_other_by_aggregate: true,
                limit: 1000,
              });
              return response(
                {
                  id: "result123",
                  query,
                  complete: false,
                  links: { query_url: "https://evil.invalid" },
                },
                201,
              );
            }
            return response({
              id: "result123",
              query,
              complete: true,
              data: { results: [{ data: { COUNT: 42, "user.email": "redacted" } }], series: [] },
            });
          },
        },
      });
      op.output.parse(value);
      assert.equal(calls, descriptor.name.endsWith("results.create") ? 2 : 1);
      assert.ok(!JSON.stringify(value).includes("evil"));
      assert.ok(!JSON.stringify(value).includes("redacted"));
    });
const get = honeycombProvider.operations[2]!;
const run = (body: unknown, status = 200) =>
  get.run({
    input: get.input.parse(get.example),
    options: get.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("HTTP200 execution failure, pending and empty complete are distinct", async () => {
  for (const [body, outcome] of [
    [{ id: "result123", query, complete: false }, "pending"],
    [{ id: "result123", query, complete: true, error: "secret" }, "failed"],
    [{ id: "result123", query, complete: true, data: { results: [] } }, "complete"],
  ] as const) {
    const parsed = get.output.parse(await run(body)) as { outcome: string };
    assert.equal(parsed.outcome, outcome);
    assert.ok(!JSON.stringify(parsed).includes("secret"));
  }
});
test("wrong identities, unsupported query, missing data and failed HTTP cannot become success", async () => {
  for (const body of [
    { id: "other", query, complete: false },
    {
      id: "result123",
      query: { ...query, breakdowns: ["user.email"] },
      complete: true,
      data: { results: [] },
    },
    { id: "result123", query, complete: true },
    { id: "result123", query, complete: false, data: { results: [] } },
    {
      id: "result123",
      query,
      complete: true,
      data: { results: Array(1001).fill({ data: { COUNT: 1 } }) },
    },
  ])
    await assert.rejects(() => run(body));
  await assert.rejects(() => run({}, 429));
  await assert.rejects(() => run({ error: "secret" }, 403));
  assert.equal(get.options.safeParse({ ...options, dataset: "__all__" }).success, false);
});
test("saved query is checked before execution; no implicit retry or polling", async () => {
  const op = honeycombProvider.operations[1]!;
  let calls = 0;
  await assert.rejects(() =>
    op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({ ...query, calculations: [{ op: "AVG", column: "secret" }] });
        },
      },
    }),
  );
  assert.equal(calls, 1);
});
