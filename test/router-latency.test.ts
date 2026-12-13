import assert from "node:assert/strict";
import { test } from "node:test";
import { openCredential } from "../src/connections/store.ts";
import type { MetricsView } from "../src/contracts/operator.ts";
import { json, standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";
import { deferred } from "./support/intake-providers.ts";

test("native latency ends at Tableau response headers while rejected-session cleanup still completes", {
  timeout: 20_000,
}, async (t) => {
  const siteId = "12345678-1234-4321-8123-123456789abc";
  const base = `/api/3.30/sites/${siteId}`;
  const entered = deferred(),
    release = deferred();
  t.after(release.resolve);
  let requests = 0;
  const provider = await standIn((req, res) => {
    if (req.url === "/api/3.30/auth/signin")
      return json(res, 200, {
        credentials: {
          token: "synthetic-tableau-session",
          site: { id: siteId, contentUrl: "reporting" },
          user: { id: "abababab-1234-4321-8123-0123456789ab" },
        },
      });
    requests++;
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-tableau-auth"], "synthetic-tableau-session");
    json(res, req.url === base + "/reject" ? 401 : 200, { provider: true });
  });
  t.after(() => provider.close());
  const f = await intakeFixture();
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "tableau-latency",
      displayName: "Tableau latency",
      ownership: "shared",
      audience: [f.siteId],
      privateHosts: true,
      apiHosts: [provider.origin + base],
      authentication: {
        method: "tableau_pat",
        siteId,
        siteContentUrl: "reporting",
        apiVersion: "3.30",
        sessionCacheSeconds: 120,
      },
      credentialPlacement: { kind: "header", name: "X-Tableau-Auth" },
      credential: { kind: "tableau-pat", name: "synthetic-pat", secret: "synthetic-pat-secret" },
    },
  });
  assert.equal(created.status, 201, await created.text());
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  const send = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: Parameters<typeof send>[1]) => {
    const response = await send(url, init);
    if (url.pathname.startsWith(base + "/")) monotonic += 65;
    return response;
  });
  let cleanupComplete = false;
  const checkout = f.c.connections.checkout.bind(f.c.connections);
  t.mock.method(f.c.connections, "checkout", async (...args: Parameters<typeof checkout>) => {
    const lease = await checkout(...args);
    const reject = lease.rejectSession;
    assert.ok(reject);
    lease.rejectSession = async () => {
      entered.resolve();
      await release.promise;
      monotonic += 175;
      await reject();
      cleanupComplete = true;
    };
    return lease;
  });
  const samples = t.mock.method(f.metrics, "recordNative");
  const successful = await f.call("/v1/native/tableau-latency/normal", {
    method: "POST",
    bearer: f.app.bearer,
  });
  assert.equal(successful.status, 200);
  assert.deepEqual(await successful.json(), { provider: true });
  let settled = false;
  const pending = f
    .call("/v1/native/tableau-latency/reject", { method: "POST", bearer: f.app.bearer })
    .then((response) => {
      settled = true;
      return response;
    });
  await entered.promise;
  assert.equal(settled, false);
  assert.equal(samples.mock.calls.length, 1);
  release.resolve();
  const rejected = await pending;
  assert.equal(rejected.status, 401);
  assert.deepEqual(await rejected.json(), { provider: true });
  assert.equal(cleanupComplete, true);
  assert.equal(requests, 2, "each native POST reaches the provider exactly once");
  const row = await f.db
    .selectFrom("connections")
    .selectAll()
    .where("definition_id", "=", "tableau-latency")
    .executeTakeFirstOrThrow();
  assert.ok(row.sealed);
  const credential = openCredential(f.c.sealer, row.id, row.sealed);
  assert.equal(credential.accessToken, undefined);
  assert.equal(credential.input?.kind, "tableau-pat");
  await f.metrics.flush();
  const snapshot = await f.db
    .selectFrom("metric_snapshots")
    .select("minute")
    .where("definition_id", "=", "tableau-latency")
    .executeTakeFirstOrThrow();
  f.h.clock.offsetMs += 60_000;
  const range = new URLSearchParams({
    from: snapshot.minute.toISOString(),
    to: new Date(snapshot.minute.getTime() + 60_000).toISOString(),
    definition: "tableau-latency",
  });
  const response = await f.call(`/v1/admin/metrics?${range}`);
  assert.equal(response.status, 200);
  const metrics = (await response.json()) as MetricsView;
  t.diagnostic(
    JSON.stringify({
      samples: samples.mock.calls.map(({ arguments: [sample] }) => sample),
      totals: metrics.totals,
    }),
  );
  assert.equal(metrics.totals.requests, 2);
  assert.equal(metrics.totals.errors, 1);
  assert.equal(metrics.totals.upstreamSamples, 2);
  assert.equal(metrics.totals.upstreamP50Ms, 100);
  assert.equal(metrics.totals.upstreamP95Ms, 100);
  assert.deepEqual(
    samples.mock.calls.map(({ arguments: [sample] }) => ({
      status: sample.status,
      upstreamMs: sample.upstreamMs,
    })),
    [
      { status: 200, upstreamMs: 65 },
      { status: 401, upstreamMs: 65 },
    ],
  );
});
