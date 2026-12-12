import assert from "node:assert/strict";
import { test } from "node:test";
import { readBody, standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";
import { restorableService } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

test("installed SDK native HEAD preserves errors, expiry recovery and provider metadata over HTTP", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  let status = 200;
  const received: { method: string | undefined; body: string }[] = [];
  const provider = await standIn((request, response) => {
    void readBody(request).then((body) => {
      received.push({ method: request.method, body: body.toString() });
      response.writeHead(status, {
        etag: '"report-v1"',
        "content-length": "123",
        "content-encoding": "gzip",
      });
      response.end();
    });
  });
  t.after(() => provider.close());
  await f.c.definitions.create("test", {
    id: "reports",
    displayName: "Reports",
    ownership: "personal",
    audience: [f.siteId],
    authentication: { method: "static" },
    apiHosts: [provider.origin],
    privateHosts: true,
  });
  await f.c.connections.setPersonalCredential(f.app.principal, "reports", {
    kind: "token",
    value: "fixture-key",
  });
  const calls: { method: string; path: string }[] = [];
  const service = await restorableService(
    {
      origin: f.origin,
      appId: "sdk-head",
      attribution: {},
      fetch: async (input, init) => {
        calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
        return fetch(input, init);
      },
    },
    f.operator.cookie,
    createService,
  );
  assert.equal(await service.restore(), true);

  await t.test(
    "service checkout failures retain their stable code and upstream outcome",
    async () => {
      await assert.rejects(service.fetch("missing", "/report", { method: "HEAD" }), {
        code: "definition-not-found",
        status: 404,
        upstream: "not-sent",
      });
      assert.equal(received.length, 0);
    },
  );

  await t.test("an expired bearer restores once and forwards HEAD once", async () => {
    await f.db
      .updateTable("app_sessions")
      .set({ expires_at: new Date(0) })
      .where("app_id", "=", "sdk-head")
      .execute();
    calls.length = 0;
    const response = await service.fetch("reports", "/report", { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("etag"), '"report-v1"');
    assert.equal(response.headers.get("content-length"), "123");
    assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.equal(response.body, null);
    assert.deepEqual(received, [{ method: "HEAD", body: "" }]);
    assert.deepEqual(calls, [
      { method: "POST", path: "/v1/native/reports/report" },
      { method: "POST", path: "/v1/session/restore" },
      { method: "POST", path: "/v1/native/reports/report" },
    ]);
    assert.equal(service.signedIn, true);
  });

  await t.test("a provider 401 is returned without restore or replay", async () => {
    status = 401;
    calls.length = 0;
    const before = received.length;
    const response = await service.fetch("reports", "/report", { method: "HEAD" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("tableau-service-error"), null);
    assert.equal(response.body, null);
    assert.equal(received.length, before + 1);
    assert.deepEqual(calls, [{ method: "POST", path: "/v1/native/reports/report" }]);
  });

  await t.test("empty and nonempty HEAD request bodies still reach the provider", async () => {
    status = 200;
    for (const body of ["", "report query"]) {
      const response = await service.fetch("reports", "/report", { method: "head", body });
      assert.equal(response.status, 200);
      assert.equal(response.body, null);
      assert.deepEqual(received.at(-1), { method: "HEAD", body });
    }
  });

  await t.test("ordinary HTTP clients retain direct HEAD status and body semantics", async () => {
    status = 401;
    const response = await f.call("/v1/native/reports/report", {
      method: "HEAD",
      bearer: f.app.bearer,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("tableau-service-native-origin"), null);
    assert.equal(response.body, null);
    assert.deepEqual(received.at(-1), { method: "HEAD", body: "" });
  });

  await t.test(
    "expired restore authority clears the old page session without a provider send",
    async () => {
      await f.db
        .updateTable("app_sessions")
        .set({ expires_at: new Date(0) })
        .where("app_id", "=", "sdk-head")
        .execute();
      await f.db
        .updateTable("restore_tokens")
        .set({ expires_at: new Date(0) })
        .execute();
      const before = received.length;
      calls.length = 0;
      await assert.rejects(service.fetch("reports", "/report", { method: "HEAD" }), {
        code: "sign-in-required",
        status: 401,
      });
      assert.equal(service.signedIn, false);
      assert.equal(received.length, before);
      assert.deepEqual(calls, [
        { method: "POST", path: "/v1/native/reports/report" },
        { method: "POST", path: "/v1/session/restore" },
      ]);
    },
  );
});
