import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { googleCloudMonitoringProvider } from "../src/extensions/google-cloud-monitoring/operations.ts";

const options = {
  projectId: "example-project",
  metricType: "compute.googleapis.com/instance/cpu/utilization",
  resourceType: "gce_instance",
};
const dates = { startTime: "2026-01-01T00:00:00Z", endTime: "2026-01-02T00:00:00Z" };
const series = (valueType: string, value: unknown) => ({
  metric: { type: options.metricType, labels: { private: "secret" } },
  resource: {
    type: "gce_instance",
    labels: { project_id: "example-project", zone: "us-central1-a", instance_id: "secret" },
  },
  metricKind: "GAUGE",
  valueType,
  points: [{ interval: { endTime: "2026-01-01T01:00:00Z" }, value }],
});
async function run(time: boolean, body: unknown, input: unknown = time ? dates : {}, status = 200) {
  const op = googleCloudMonitoringProvider.operations[time ? 1 : 0]!;
  return op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://monitoring.googleapis.com/v3/projects");
        assert.equal(r.method, "GET");
        const u = new URL(r.host! + r.path);
        assert.match(u.pathname, /\/example-project\//);
        const filter = u.searchParams.get("filter")!;
        assert.match(filter, /metric.type = "compute.googleapis.com/);
        if (time) {
          assert.match(filter, /project = "example-project"/);
          assert.equal(u.searchParams.get("view"), "FULL");
          assert.equal(u.searchParams.get("aggregation.perSeriesAligner"), "ALIGN_MEAN");
          assert.equal(u.searchParams.get("aggregation.alignmentPeriod"), "300s");
        }
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  }) as Promise<any>;
}
test("Cloud Monitoring descriptor and FULL point pages use fixed metric/project and native cursor", async () => {
  const d = await run(false, {
    metricDescriptors: [
      {
        name: `projects/example-project/metricDescriptors/${options.metricType}`,
        type: options.metricType,
        metricKind: "GAUGE",
        valueType: "DOUBLE",
        unit: "1",
        metadata: { samplePeriod: "60s", ingestDelay: "240s" },
      },
    ],
    nextPageToken: "opaque",
  });
  assert.equal(d.result.metricDescriptors[0].metadata.ingestDelay, "240s");
  const r = await run(true, {
    timeSeries: [series("DOUBLE", { doubleValue: 0.5 })],
    nextPageToken: "opaque",
    executionErrors: [{ message: "private" }],
  });
  assert.equal(r.outcome, "partial");
  assert.equal(r.executionErrorCount, 1);
  assert.doesNotMatch(JSON.stringify(r), /secret|private/);
  assert.equal(r.result.timeSeries[0].resource.labels.zone, "us-central1-a");
});
test("Cloud Monitoring int64 and distribution/string/bool types remain native", async () => {
  for (const [k, v] of [
    ["INT64", { int64Value: "9007199254740993" }],
    ["BOOL", { boolValue: true }],
    ["STRING", { stringValue: "value" }],
    [
      "DISTRIBUTION",
      {
        distributionValue: {
          count: "2",
          mean: 1,
          bucketCounts: ["1", "1"],
          bucketOptions: { explicitBuckets: { bounds: [1] } },
          exemplars: [{ attachments: ["secret"] }],
        },
      },
    ],
  ] as const) {
    const r = await run(true, { timeSeries: [series(k, v)] });
    assert.equal(r.result.timeSeries[0].valueType, k);
    assert.doesNotMatch(JSON.stringify(r), /secret|exemplars/);
    if (k === "INT64")
      assert.equal(r.result.timeSeries[0].points[0].value.int64Value, "9007199254740993");
  }
});
test("Cloud Monitoring rejects changed scope, mismatched types, point-count overflow and arbitrary input", async () => {
  await assert.rejects(run(true, { timeSeries: [{ ...series("DOUBLE", { int64Value: "1" }) }] }));
  const other = series("DOUBLE", { doubleValue: 1 });
  other.resource.labels.project_id = "other-project";
  await assert.rejects(run(true, { timeSeries: [other] }));
  await assert.rejects(
    run(
      true,
      { timeSeries: [series("DOUBLE", { doubleValue: 1 }), series("DOUBLE", { doubleValue: 1 })] },
      { ...dates, pageSize: 1 },
    ),
  );
  await assert.rejects(run(true, { error: { message: "private" } }, dates, 429));
  assert.equal(
    googleCloudMonitoringProvider.operations[1]!.input.safeParse({ ...dates, filter: "private" })
      .success,
    false,
  );
});
test("Cloud Monitoring service-account and delegated presets validate and resolve exact read scope", () => {
  for (const suffix of ["service-account", "oauth"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/google-cloud-monitoring-${suffix}.json`, import.meta.url),
        "utf8",
      ),
    );
    const v = validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() });
    assert.deepEqual(v.errors, []);
    assert.deepEqual(t.definition.scopes, ["https://www.googleapis.com/auth/monitoring.read"]);
    const registry = new Extensions({ providerPackages: [googleCloudMonitoringProvider] });
    for (const op of googleCloudMonitoringProvider.operations)
      assert.equal(
        registry.resolve(op.name, { contractMajor: 1, enabled: true, options }, {
          ...v.definition,
          version: 1,
          generation: 1,
        } as ConnectionDefinition).ready,
        true,
      );
  }
});

test("malformed Monitoring int64 strings return classified provider errors", async () => {
  for (const point of [
    { int64Value: "invalid" },
    { distributionValue: { count: "invalid" } },
    { distributionValue: { count: "1", bucketCounts: ["invalid"] } },
  ])
    await assert.rejects(
      run(true, {
        timeSeries: [series("distributionValue" in point ? "DISTRIBUTION" : "INT64", point)],
      }),
      { code: "google-cloud-monitoring-invalid-response" },
    );
});

test("Monitoring preserves signed int64 and nonnegative count boundaries as strings", async () => {
  for (const int64Value of ["-9223372036854775808", "9223372036854775807"]) {
    const result = await run(true, { timeSeries: [series("INT64", { int64Value })] });
    assert.equal(result.result.timeSeries[0].points[0].value.int64Value, int64Value);
  }
  for (const count of ["0", "9223372036854775807"]) {
    const result = await run(true, {
      timeSeries: [series("DISTRIBUTION", { distributionValue: { count, bucketCounts: [count] } })],
    });
    assert.equal(result.result.timeSeries[0].points[0].value.distributionValue.count, count);
  }
  for (const point of [
    { int64Value: "-9223372036854775809" },
    { int64Value: "9223372036854775808" },
    { distributionValue: { count: "-1" } },
    { distributionValue: { count: "9223372036854775808" } },
    { distributionValue: { count: "0", bucketCounts: ["-1"] } },
  ])
    await assert.rejects(
      run(true, {
        timeSeries: [series("distributionValue" in point ? "DISTRIBUTION" : "INT64", point)],
      }),
      { code: "google-cloud-monitoring-invalid-response" },
    );
});
