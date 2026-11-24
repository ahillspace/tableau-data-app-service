import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { lokiProvider } from "../src/extensions/loki/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [lokiProvider] });
const options = {
  apiBase: "https://tenant.invalid/loki/api/v1",
  queries: [{ id: "report", expression: 'sum(rate({service_name="api"}[5m]))' }],
  allowedLabels: ["job"],
  tenantId: "business",
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const vector = {
  status: "success",
  data: {
    resultType: "vector",
    result: [{ metric: { job: "api", email: "private" }, value: [1767225600, "NaN"] }],
    stats: { private: "removed" },
  },
};
for (const auth of ["basic", "bearer"])
  for (const descriptor of lokiProvider.operations)
    test(`${auth} ${descriptor.name} registered exact-server wire`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(`../src/catalog/templates/loki-${auth}.json`, import.meta.url),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: `fixture-${auth}` },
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
        { contractMajor: 1, enabled: true, options },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const range = descriptor.name.endsWith("range");
      const result = await op.run({
        input: op.input.parse(
          range
            ? { queryId: "report", start: 1767225600, end: 1767229200, step: 60 }
            : { queryId: "report", time: 1767225600 },
        ),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            const url = destination(definition, req.path, req.host).url;
            assert.equal(url.origin, "https://tenant.invalid");
            assert.equal(url.pathname, range ? "/loki/api/v1/query_range" : "/loki/api/v1/query");
            assert.equal(req.method, "GET");
            assert.equal(url.searchParams.get("query"), options.queries[0]!.expression);
            assert.equal(
              url.searchParams.get(range ? "start" : "time"),
              "2026-01-01T00:00:00.000Z",
            );
            assert.equal(req.headers?.find(([k]) => k === "X-Scope-OrgID")?.[1], "business");
            return response(
              range
                ? {
                    status: "success",
                    data: {
                      resultType: "matrix",
                      result: [
                        {
                          metric: { job: "api", email: "private" },
                          values: [
                            [1767225600, "+Inf"],
                            [1767225660, "1.25"],
                          ],
                        },
                      ],
                    },
                  }
                : vector,
            );
          },
        },
      });
      op.output.parse(result);
      assert.ok(!JSON.stringify(result).includes("private"));
    });
const op = lokiProvider.operations[0]!;
const run = (body: unknown, status = 200) =>
  op.run({
    input: op.input.parse({ queryId: "report", time: 1767225600 }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("warnings, execution failures and partial data remain explicit", async () => {
  for (const [body, status, outcome] of [
    [{ ...vector, warnings: ["secret"] }, 200, "partial"],
    [{ status: "error", errorType: "timeout", error: "secret" }, 503, "error"],
    [{ ...vector, status: "error", errorType: "execution", error: "secret" }, 422, "partial"],
  ] as const) {
    const result = op.output.parse(await run(body, status)) as { outcome: string };
    assert.equal(result.outcome, outcome);
    assert.ok(!JSON.stringify(result).includes("secret"));
  }
  await assert.rejects(() => run({}, 429));
});
test("unknown reports, credential URLs and unbounded ranges fail closed", async () => {
  assert.equal(
    op.options.safeParse({ ...options, apiBase: "https://user:secret@tenant.invalid/loki/api/v1" })
      .success,
    false,
  );
  assert.equal(
    op.options.safeParse({ ...options, apiBase: "https://tenant.invalid/loki/api/v1?token=secret" })
      .success,
    false,
  );
  assert.equal(
    op.input.safeParse({ queryId: "report", time: 1767225600, query: "raw" }).success,
    false,
  );
  const range = lokiProvider.operations[1]!;
  for (const input of [
    { queryId: "report", start: 0, end: 864000, step: 60 },
    { queryId: "report", start: 0, end: 20000, step: 1 },
  ])
    assert.equal(range.input.safeParse(input).success, false);
  let calls = 0;
  await assert.rejects(() =>
    op.run({
      input: op.input.parse({ queryId: "other", time: 0 }),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({});
        },
      },
    }),
  );
  assert.equal(calls, 0);
});
test("malformed samples, unsupported streams/histograms and oversized series fail", async () => {
  for (const body of [
    { status: "success" },
    { status: "success", data: { resultType: "streams", result: [] } },
    {
      status: "success",
      data: { resultType: "vector", result: [{ metric: {}, histogram: [1, {}] }] },
    },
    {
      status: "success",
      data: { resultType: "vector", result: Array(1001).fill({ metric: {}, value: [1, "1"] }) },
    },
  ])
    await assert.rejects(() => run(body));
});
