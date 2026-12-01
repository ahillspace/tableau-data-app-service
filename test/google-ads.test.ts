import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { googleAdsProvider } from "../src/extensions/google-ads/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [googleAdsProvider] });
const options = { customerId: "1234567890", loginCustomerId: "0987654321" };
const definitions = ["google-ads-oauth", "google-ads-service-account"].map((name) => {
  const template = JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
  );
  const checked = validateDefinition({ ...template.definition, id: name }, { siteIds: new Set() });
  assert.deepEqual(checked.errors, []);
  return { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
});
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const definition of definitions)
  for (const descriptor of googleAdsProvider.operations)
    test(`${definition.id} ${descriptor.name} registered wire`, async () => {
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const discovery = descriptor.name.endsWith("list-accessible");
      const result = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            assert.equal(
              destination(definition, req.path, req.host).url.origin,
              "https://googleads.googleapis.com",
            );
            assert.equal(
              req.path,
              discovery
                ? "/customers:listAccessibleCustomers"
                : "/customers/1234567890/googleAds:search",
            );
            assert.ok(!req.headers?.some(([key]) => key.toLowerCase() === "developer-token"));
            assert.equal(
              req.headers?.find(([key]) => key === "login-customer-id")?.[1],
              discovery ? undefined : options.loginCustomerId,
            );
            if (!discovery) {
              const body = JSON.parse(req.body as string);
              assert.match(body.query, /^SELECT /);
              assert.equal(body.pageSize, undefined);
              assert.deepEqual(body.searchSettings, { returnTotalResultsCount: true });
            }
            return response(
              discovery
                ? { resourceNames: ["customers/1234567890"] }
                : {
                    results: [
                      {
                        customer: { id: "1234567890" },
                        metrics: { costMicros: "9007199254740993" },
                        secret: "removed",
                      },
                    ],
                    nextPageToken: "opaque",
                    totalResultsCount: "10001",
                  },
            );
          },
        },
      });
      op.output.parse(result);
      assert.ok(!JSON.stringify(result).includes("secret"));
    });
const reporting = googleAdsProvider.operations.find(
  (op) => op.name === "google-ads.campaigns.report",
)!;
function run(body: unknown, status = 200, opts: unknown = options) {
  return reporting.run({
    input: reporting.input.parse(reporting.example),
    options: reporting.options.parse(opts),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
}
test("customer binding, dates and secret options fail closed", async () => {
  for (const definition of definitions) {
    const binding = { contractMajor: 1, enabled: true, options: {} };
    const resolved = registry.resolve(reporting.name, binding, definition);
    assert.equal(resolved.ready, false);
    assert.equal(resolved.ready ? undefined : resolved.reason, "operation-options-invalid");
    const checked = registry.validateBindings({
      ...definition,
      operations: { [reporting.name]: binding },
    });
    assert.ok(checked.errors.some((error) => error.path.endsWith("options.customerId")));
    assert.ok(registry.resolve("google-ads.customers.list-accessible", binding, definition).ready);
  }
  assert.equal(
    reporting.options.safeParse({ ...options, developerToken: "secret" }).success,
    false,
  );
  for (const value of [
    { startDate: "2026-02-01", endDate: "2026-01-01" },
    { startDate: "2020-01-01", endDate: "2026-01-01" },
    { startDate: "2026-01-01", endDate: "2026-01-01", query: "DELETE" },
  ])
    assert.equal(reporting.input.safeParse(value).success, false);
});
test("opaque token and identical GAQL; no API page_size", async () => {
  const base = reporting.input.parse(reporting.example) as Record<string, unknown>;
  let first = "";
  for (const pageToken of [undefined, "opaque+/="]) {
    await reporting.run({
      input: reporting.input.parse({ ...base, pageToken }),
      options: reporting.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          const body = JSON.parse(req.body as string);
          if (!first) first = body.query;
          assert.equal(body.query, first);
          assert.equal(body.pageToken, pageToken);
          return response({});
        },
      },
    });
  }
});
test("failure and bounded page semantics are explicit", async () => {
  for (const [body, status] of [
    [{ error: { message: "secret" } }, 200],
    [{ error: { message: "secret" } }, 403],
    [{}, 429],
    [{ results: Array(10001).fill({}) }, 200],
  ] as const)
    await assert.rejects(() => run(body, status));
  const empty = await run({});
  assert.deepEqual(reporting.output.parse(empty), {
    httpStatus: 200,
    customerId: options.customerId,
    result: { results: [] },
  });
});
