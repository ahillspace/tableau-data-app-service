import assert from "node:assert/strict";
import test from "node:test";
import type { MetricsView } from "../src/contracts/operator.ts";
import { json, standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";

test("missing application material records one native 409 without latency or provider work", async (t) => {
  let providerRequests = 0;
  const provider = await standIn((_request, response) => {
    providerRequests++;
    json(response, 200, {});
  });
  t.after(() => provider.close());
  const f = await intakeFixture();
  t.after(() => f.close());
  let wallClock = Date.now();
  t.mock.method(f.h.clock, "now", () => new Date(wallClock));
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "application-material",
      displayName: "Application material",
      ownership: "shared",
      audience: [f.siteId],
      privateHosts: true,
      enabled: true,
      apiHosts: [provider.origin],
      scopes: [],
      credentialPlacement: { kind: "bearer" },
      authentication: {
        method: "client_credentials",
        tokenEndpoint: provider.origin + "/token",
        clientAuthentication: { method: "client_secret_basic", clientId: "synthetic-client" },
        scopeParameter: { name: "scope", separator: " " },
        response: {
          format: "json",
          rules: { successStatuses: [200] },
          mapping: { accessToken: ["access_token"] },
        },
      },
      secrets: { clientSecret: "synthetic-secret" },
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const { definition } = await create.json();
  const clear = await f.call("/v1/admin/definitions/application-material/secrets", {
    method: "PUT",
    body: { expectedVersion: definition.version, secrets: { clientSecret: null } },
  });
  assert.equal(clear.status, 200, await clear.clone().text());
  const records = t.mock.method(f.metrics, "recordNative");
  const unknown = await f.call("/v1/native/unknown/native", { bearer: f.app.bearer });
  assert.equal(unknown.status, 404);
  assert.equal(records.mock.calls.length, 0);
  const missing = await f.call("/v1/native/application-material/native", { bearer: f.app.bearer });
  assert.equal(missing.status, 409, await missing.clone().text());
  const body = await missing.json();
  assert.equal(body.error.code, "credential-unavailable");
  assert.equal(body.error.upstream, "not-sent");
  assert.equal(providerRequests, 0);
  assert.deepEqual(
    records.mock.calls.map(({ arguments: [sample] }) => sample),
    [{ definitionId: "application-material", status: 409 }],
  );
  await f.metrics.flush();
  wallClock += 60_000;
  const response = await f.call("/v1/admin/metrics");
  assert.equal(response.status, 200, await response.clone().text());
  const metrics = (await response.json()) as MetricsView;
  assert.equal(metrics.totals.requests, 1);
  assert.equal(metrics.totals.errors, 1);
  assert.equal(metrics.totals.upstreamSamples, 0);
  assert.equal(metrics.totals.upstreamP50Ms, null);
  assert.equal(metrics.totals.upstreamP95Ms, null);
  assert.ok(
    metrics.series.every(
      (series) =>
        series.definitionId === "application-material" &&
        series.status === 409 &&
        series.upstreamSamples === 0,
    ),
  );
});
