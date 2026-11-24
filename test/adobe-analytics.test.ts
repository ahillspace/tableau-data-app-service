import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { placeCredential } from "../src/connections/placement.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { adobeAnalyticsProvider } from "../src/extensions/adobe-analytics/operations.ts";

const options = {
  companyId: "company",
  reportSuiteId: "suite",
  metricIds: ["metrics/pageviews"],
  dimension: "variables/daterangeday",
  segmentId: "segment",
};
const report = {
  totalPages: 2,
  firstPage: true,
  lastPage: false,
  numberOfElements: 1,
  number: 0,
  totalElements: 2,
  columns: { dimension: { id: "variables/daterangeday" }, columnIds: ["0"] },
  rows: [{ itemId: "1", value: "2026-01-01", data: [42] }],
  summaryData: { totals: [50] },
};
async function run(name: string, body: unknown, input: unknown = {}, status = 200) {
  const op = adobeAnalyticsProvider.operations.find((o) => o.name === `adobe-analytics.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        path = r.path;
        assert.equal(r.host, "https://analytics.adobe.io");
        assert.equal(
          r.headers?.some(([k]) => k === "x-api-key" || k === "authorization"),
          false,
        );
        if (name === "reports.run") {
          assert.equal(r.method, "POST");
          const b = JSON.parse(r.body as string);
          assert.equal(b.rsid, "suite");
          assert.equal(b.metricContainer.metrics[0].id, "metrics/pageviews");
          assert.equal(b.globalFilters[1].segmentId, "segment");
          assert.equal(b.settings.limit, 25);
        }
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { result: result as any, path };
}
const dates = { from: "2026-01-01T00:00:00Z", to: "2026-01-15T00:00:00Z" };
test("Adobe aggregate reports preserve columns, totals and native page identity", async () => {
  const { result, path } = await run("reports.run", report, dates);
  assert.equal(path, "/api/company/reports");
  assert.equal(result.nextPage, 1);
  assert.equal(result.result.rows[0].data[0], 42);
  assert.deepEqual(result.result.summaryData.totals, [50]);
});
test("Adobe metadata uses distinct documented envelopes and fixed company/suite", async () => {
  assert.equal(
    (
      await run("company.get", {
        imsOrgs: [
          {
            companies: [
              { globalCompanyId: "other" },
              { globalCompanyId: "company", companyName: "Approved" },
            ],
          },
        ],
      })
    ).result.result.companyName,
    "Approved",
  );
  assert.match(
    (await run("report-suites.list", [{ rsid: "suite", name: "Allowed" }])).path,
    /reportsuites\/collections\/suites\?rsids=suite/,
  );
  for (const name of ["dimensions.list", "metrics.list"])
    assert.deepEqual(
      (await run(name, [{ id: "component", name: "Name", secret: "private" }])).result.result,
      [{ id: "component", name: "Name" }],
    );
  assert.deepEqual(
    (
      await run("segments.get", {
        id: "segment",
        name: "Audience",
        definition: { private: true },
        owner: { email: "private" },
      })
    ).result.result,
    { id: "segment", name: "Audience" },
  );
});
test("Adobe explicit column failures are partial without raw descriptions", async () => {
  const r = (
    await run(
      "reports.run",
      {
        ...report,
        columns: {
          ...report.columns,
          columnErrors: [
            { columnId: "0", errorCode: "unauthorized_metric", errorDescription: "private" },
          ],
        },
      },
      dates,
    )
  ).result;
  assert.equal(r.outcome, "partial");
  assert.doesNotMatch(JSON.stringify(r), /private/);
});
test("Adobe rejects malformed reports, mismatched pages/suites and HTTP failures", async () => {
  await assert.rejects(run("reports.run", { ...report, number: 1 }, dates));
  await assert.rejects(
    run("reports.run", { ...report, columns: { ...report.columns, columnIds: ["wrong"] } }, dates),
  );
  await assert.rejects(run("report-suites.list", [{ rsid: "other" }]));
  await assert.rejects(run("reports.run", { error: "private" }, dates));
  await assert.rejects(run("reports.run", { error: "private" }, dates, 429));
});
test("Adobe preset validates separate OAuth client identifier placement", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/adobe-analytics.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: "adobe-analytics" }, { siteIds: new Set() }).errors,
    [],
  );
  assert.deepEqual(t.definition.credentialPlacement, {
    kind: "bearer-client-id",
    name: "x-api-key",
  });
  assert.equal(
    t.definition.authentication.tokenEndpoint,
    "https://ims-na1.adobelogin.com/ims/token/v3",
  );
  const request = {
    method: "GET",
    target: "/api/company/metrics",
    headers: [
      ["authorization", "wrong"],
      ["x-api-key", "wrong"],
    ] as [string, string][],
    body: null,
  };
  placeCredential(
    request,
    t.definition.credentialPlacement,
    { accessToken: "synthetic-token" } as any,
    undefined,
    "synthetic-client",
  );
  assert.deepEqual(request.headers, [
    ["authorization", "Bearer synthetic-token"],
    ["x-api-key", "synthetic-client"],
  ]);
});
