import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/google-play-reporting.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { googlePlayReportingProvider } from "../src/extensions/google-play-reporting/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (n: string) =>
  googlePlayReportingProvider.operations.find((o) => o.name === `google-play-reporting.${n}`)!;
const dates = { fromDate: "2026-01-01", toDate: "2026-02-01" };
async function run(
  name: string,
  body: unknown,
  input: unknown = dates,
  requests: ProviderRequest[] = [],
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse({ packageName: "com.example.report" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [["retry-after", "3"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
}
const row = {
  aggregationPeriod: "DAILY",
  startTime: { year: 2026, month: 1, day: 2, timeZone: { id: "America/Los_Angeles" } },
  metrics: [
    {
      metric: "crashRate",
      decimalValue: { value: "0.123456789012345678901" },
      decimalValueConfidenceInterval: {
        lowerBound: { value: "0.1" },
        upperBound: { value: "0.2" },
      },
    },
    { metric: "distinctUsers", decimalValue: { value: "10000" } },
  ],
};
test("Play service account preset and four discoverable app-bound reporting reads", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [googlePlayReportingProvider] });
  assert.equal(googlePlayReportingProvider.operations.length, 4);
  assert.deepEqual(template.definition.scopes, [
    "https://www.googleapis.com/auth/playdeveloperreporting",
  ]);
  assert.equal(
    op("crash.query-daily").input.safeParse({ ...dates, filter: "private" }).success,
    false,
  );
  assert.equal(
    op("crash.query-daily").input.safeParse({ fromDate: "2025-01-01", toDate: "2026-01-01" })
      .success,
    false,
  );
});
test("Play daily aggregate wire and exact decimal/confidence intervals", async () => {
  const requests: ProviderRequest[] = [];
  assert.deepEqual(await run("crash.query-daily", { rows: [row] }, dates, requests), {
    rows: [row],
    next: null,
    timezone: "America/Los_Angeles",
    endExclusive: true,
  });
  assert.equal(requests[0]?.host, "https://playdeveloperreporting.googleapis.com/v1beta1");
  assert.equal(requests[0]?.path, "/apps/com.example.report/crashRateMetricSet:query");
  assert.equal(requests[0]?.method, "POST");
  const body = JSON.parse(String(requests[0]?.body));
  assert.deepEqual(body.metrics, ["crashRate", "userPerceivedCrashRate", "distinctUsers"]);
  assert.deepEqual(body.dimensions, []);
  assert.equal(body.userCohort, "OS_PUBLIC");
  assert.equal(body.timelineSpec.startTime.timeZone.id, "America/Los_Angeles");
  assert.equal(body.pageSize, 100);
  assert.equal(body.filter, undefined);
});
test("Play freshness identity and ANR result selection", async () => {
  const freshness = {
    name: "apps/com.example.report/anrRateMetricSet",
    freshnessInfo: {
      freshnesses: [
        { aggregationPeriod: "DAILY", latestEndTime: { year: 2026, month: 1, day: 31 } },
      ],
    },
  };
  assert.deepEqual(await run("anr.get", freshness, {}), freshness);
  await assert.rejects(run("crash.get", freshness, {}));
  const requests: ProviderRequest[] = [];
  await run("anr.query-daily", { rows: [] }, dates, requests);
  assert.deepEqual(JSON.parse(String(requests[0]?.body)).metrics, [
    "anrRate",
    "userPerceivedAnrRate",
    "distinctUsers",
  ]);
});
test("Play continuation carries native token and original context, rejects drift before network", async () => {
  const first = (await run("crash.query-daily", { nextPageToken: "opaque+next" })) as {
    next: unknown;
  };
  const requests: ProviderRequest[] = [];
  await run("crash.query-daily", { rows: [] }, { ...dates, cursor: first.next }, requests);
  assert.equal(JSON.parse(String(requests[0]?.body)).pageToken, "opaque+next");
  const rejected: ProviderRequest[] = [];
  await assert.rejects(
    run("anr.query-daily", { rows: [] }, { ...dates, cursor: first.next }, rejected),
  );
  assert.equal(rejected.length, 0);
  await assert.rejects(
    run("crash.query-daily", { nextPageToken: "opaque+next" }, { ...dates, cursor: first.next }),
  );
});
test("Play aggregate validation, empty-data semantics and rates", async () => {
  for (const bad of [
    { ...row, startTime: { year: 2025, month: 12, day: 1 } },
    { ...row, metrics: [{ metric: "errorStackTrace", decimalValue: { value: "1" } }] },
    { ...row, dimensions: [{ dimension: "countryCode", stringValue: "US" }] },
  ])
    await assert.rejects(run("crash.query-daily", { rows: [bad] }));
  assert.deepEqual(((await run("crash.query-daily", {})) as { rows: unknown[] }).rows, []);
  const requests: ProviderRequest[] = [];
  await assert.rejects(
    run("crash.query-daily", { message: "private" }, dates, requests, 429),
    (e: unknown) =>
      e instanceof Error &&
      "retryAfterSeconds" in e &&
      e.retryAfterSeconds === 3 &&
      !e.message.includes("private"),
  );
  assert.equal(requests.length, 1);
});
