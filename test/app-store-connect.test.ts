import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/app-store-connect.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { appStoreConnectProvider } from "../src/extensions/app-store-connect/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (s: string) =>
  appStoreConnectProvider.operations.find((o) => o.name === `app-store-connect.${s}`)!;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  requests: ProviderRequest[] = [],
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse({
      appId: "123456789",
      ...(name === "reports.list"
        ? { requestId: "request-1" }
        : name === "report-instances.list"
          ? { reportId: "r1-request-1" }
          : {}),
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [["retry-after", "4"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
}
test("Apple ES256 short team JWT and four discoverable existing-resource reads", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [appStoreConnectProvider] });
  assert.equal(appStoreConnectProvider.operations.length, 4);
  assert.deepEqual(template.definition.authentication.jwt, {
    algorithm: "ES256",
    issuer: { credential: "issuer" },
    audience: "appstoreconnect-v1",
    keyId: { credential: "keyId", required: true },
    ttlSeconds: 600,
  });
  assert.equal(op("reports.list").input.safeParse({ requestId: "other" }).success, false);
});
test("Apple existing requests/reports/instances/versions preserve native IDs and strip relationships", async () => {
  for (const [name, type, attributes] of [
    [
      "report-requests.list",
      "analyticsReportRequests",
      { accessType: "ONGOING", stoppedDueToInactivity: false },
    ],
    ["reports.list", "analyticsReports", { name: "App Crashes", category: "PERFORMANCE" }],
    [
      "report-instances.list",
      "analyticsReportInstances",
      { granularity: "DAILY", processingDate: "2026-01-01" },
    ],
    [
      "app-versions.list",
      "appStoreVersions",
      { platform: "IOS", versionString: "2.1", appStoreState: "READY_FOR_SALE" },
    ],
  ] as const) {
    const requests: ProviderRequest[] = [];
    const r = await run(
      name,
      {
        data: [
          {
            type,
            id: "resource-1",
            attributes,
            relationships: { segments: { url: "https://secret.invalid" } },
          },
        ],
        links: {},
      },
      { limit: 2 },
      requests,
    );
    assert.deepEqual(r, { data: [{ type, id: "resource-1", attributes }], next: null });
    assert.equal(requests[0]?.host, "https://api.appstoreconnect.apple.com/v1");
    assert.equal(requests[0]?.method, "GET");
    assert.ok(!JSON.stringify(r).includes("secret"));
  }
});
test("Apple native next cursor is restricted to exact report path and page size", async () => {
  const next =
    "https://api.appstoreconnect.apple.com/v1/analyticsReports/r1-request-1/instances?cursor=Ab%2B%3D&limit=2";
  const requests: ProviderRequest[] = [];
  assert.deepEqual(
    await run("report-instances.list", { data: [], links: { next } }, { limit: 2 }),
    { data: [], next },
  );
  await run("report-instances.list", { data: [] }, { limit: 2, cursor: next }, requests);
  assert.ok(requests[0]?.path.endsWith("cursor=Ab%2B%3D&limit=2"));
  for (const bad of [
    next.replace("r1-request-1", "other"),
    next + "&include=segments",
    next.replace("limit=2", "limit=3"),
    next.replace("api.appstoreconnect.apple.com", "evil.invalid"),
  ])
    await assert.rejects(
      run("report-instances.list", { data: [], links: { next: bad } }, { limit: 2 }),
    );
});
test("Apple invalid resources and throttling fail without replay or body leakage", async () => {
  await assert.rejects(run("reports.list", { data: [{ type: "wrong", id: "x", attributes: {} }] }));
  const requests: ProviderRequest[] = [];
  await assert.rejects(
    run("reports.list", { errors: [{ detail: "private" }] }, {}, requests, 429),
    (e: unknown) =>
      e instanceof Error &&
      "retryAfterSeconds" in e &&
      e.retryAfterSeconds === 4 &&
      !e.message.includes("private"),
  );
  assert.equal(requests.length, 1);
});
