import assert from "node:assert/strict";
import { test } from "node:test";
import { readBody, standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const installed = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

function bodyCases() {
  const params = new URLSearchParams("order=123&tag=a&tag=b");
  const form = new FormData();
  form.append("order", "123");
  form.append("tag", "a");
  form.append("tag", "b");
  form.append("attachment", new File(["original"], "order.txt", { type: "text/plain" }));
  const buffer = new TextEncoder().encode("123").buffer;
  const bytes = new TextEncoder().encode("x123y");
  const viewBytes = new TextEncoder().encode("x123y");
  return [
    { name: "params", body: params, change: () => params.set("order", "124") },
    { name: "form", body: form, change: () => form.set("order", "124") },
    { name: "buffer", body: buffer, change: () => new Uint8Array(buffer).fill(52) },
    { name: "slice", body: bytes.subarray(1, 4), change: () => bytes.fill(52) },
    {
      name: "data-view",
      body: new DataView(viewBytes.buffer, 1, 3),
      change: () => viewBytes.fill(52),
    },
    { name: "string", body: "123", change: () => {} },
    { name: "blob", body: new Blob(["123"], { type: "text/plain" }), change: () => {} },
  ];
}

async function contents(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data"))
    return request.text();
  const entries = [];
  for (const [key, value] of await request.formData())
    entries.push([
      key,
      typeof value === "string"
        ? value
        : { name: value.name, type: value.type, text: await value.text() },
    ]);
  return entries;
}

test("SDK request inputs stay fixed across ordinary sends, initial restore and same-viewer recovery", async (t) => {
  for (const entry of ["request", "fetch"] as const) {
    for (const phase of ["ordinary", "initial", "recovery"] as const) {
      for (const sample of bodyCases()) {
        await t.test(`${entry} ${phase} ${sample.name}`, async () => {
          const restoring = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const sent: Request[] = [];
          let holdRestore = false;
          const service = await restorableService({
            origin: "https://service.test",
            appId: "a",
            attribution: {},
            fetch: async (url, init) => {
              if (String(url).endsWith("/restore")) {
                if (holdRestore) {
                  restoring.resolve();
                  await release.promise;
                }
                return sessionResponse();
              }
              sent.push(new Request(url, init));
              if (phase === "recovery" && sent.length === 1)
                return Response.json(
                  { error: { code: "sign-in-required" } },
                  { status: 401, headers: { "tableau-service-error": "1" } },
                );
              return new Response("ok");
            },
          });
          if (phase !== "initial") await service.restore();
          holdRestore = true;
          const headers = new Headers({ "x-order": "123" });
          const init: RequestInit = { method: "POST", headers, body: sample.body };
          const expected = await contents(new Request("https://service.test/write", init));
          const pending =
            entry === "request"
              ? service.request("/write", init)
              : service.fetch("orders", "/write", init);
          if (phase !== "ordinary") await restoring.promise;
          sample.change();
          headers.set("x-order", "124");
          init.method = "DELETE";
          init.headers = { "x-order": "125" };
          init.body = "replacement";
          release.resolve();
          assert.equal(await (await pending).text(), "ok");
          assert.equal(sent.length, phase === "recovery" ? 2 : 1);
          for (const request of sent) {
            assert.equal(request.method, "POST");
            assert.equal(request.headers.get("x-order"), "123");
            assert.deepEqual(await contents(request), expected);
          }
        });
      }
    }
  }
});

test("installed native SDK preserves submitted inputs over HTTP in every authentication state", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const received: {
    method: string | undefined;
    order: string | undefined;
    body: Awaited<ReturnType<typeof contents>>;
  }[] = [];
  const provider = await standIn((request, response) => {
    void readBody(request).then(async (body) => {
      received.push({
        method: request.method,
        order: request.headers["x-order"] as string | undefined,
        body: await contents(
          new Request("https://provider.test/write", {
            method: "POST",
            headers: { "content-type": request.headers["content-type"] ?? "" },
            body: new Uint8Array(body),
          }),
        ),
      });
      response.end("ok");
    });
  });
  t.after(() => provider.close());
  await f.c.definitions.create("test", {
    id: "orders",
    displayName: "Orders",
    ownership: "personal",
    audience: [f.siteId],
    authentication: { method: "static" },
    apiHosts: [provider.origin],
    privateHosts: true,
  });
  await f.c.connections.setPersonalCredential(f.app.principal, "orders", {
    kind: "token",
    value: "fixture-key",
  });
  let gate:
    | {
        started: ReturnType<typeof Promise.withResolvers<void>>;
        release: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const service = await restorableService(
    {
      origin: f.origin,
      appId: "sdk-snapshot",
      attribution: {},
      fetch: async (input, init) => {
        if (gate && String(input).endsWith("/restore")) {
          gate.started.resolve();
          await gate.release.promise;
        }
        return fetch(input, init);
      },
    },
    f.operator.cookie,
    installed.createService,
  );
  for (const phase of ["ordinary", "initial", "recovery"] as const) {
    for (const sample of bodyCases()) {
      await t.test(`${phase} ${sample.name}`, async () => {
        gate = undefined;
        await service.restore();
        if (phase === "initial") service.signOut();
        if (phase === "recovery")
          await f.db
            .updateTable("app_sessions")
            .set({ expires_at: new Date(0) })
            .where("app_id", "=", "sdk-snapshot")
            .execute();
        if (phase !== "ordinary")
          gate = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
        const headers = new Headers({ "x-order": "123" });
        const init: RequestInit = { method: "POST", headers, body: sample.body };
        const expected = await contents(new Request("https://service.test/write", init));
        const before = received.length;
        const pending = service.fetch("orders", "/write", init);
        if (gate) {
          await gate.started.promise;
          assert.equal(
            received.length,
            before,
            "authentication rejected the first attempt before forwarding",
          );
        }
        sample.change();
        headers.set("x-order", "124");
        init.method = "DELETE";
        init.body = "replacement";
        gate?.release.resolve();
        assert.equal(await (await pending).text(), "ok");
        assert.equal(received.length, before + 1, "the provider receives the action once");
        assert.deepEqual(received.at(-1), { method: "POST", order: "123", body: expected });
      });
    }
  }
});

test("streamed request bodies remain single-send and are not collected for recovery", async () => {
  for (const entry of ["request", "fetch"] as const) {
    let restores = 0;
    let sends = 0;
    const body = new ReadableStream<Uint8Array>({ start() {} }, { highWaterMark: 0 });
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: async (url, init) => {
        if (String(url).endsWith("/restore")) {
          restores++;
          return sessionResponse();
        }
        sends++;
        assert.equal(init?.body, body);
        assert.equal(body.locked, false);
        return Response.json(
          { error: { code: "sign-in-required" } },
          { status: 401, headers: { "tableau-service-error": "1" } },
        );
      },
    });
    const pending =
      entry === "request"
        ? service.request("/write", { method: "POST", body })
        : service.fetch("orders", "/write", { method: "POST", body });
    await assert.rejects(pending, { code: "sign-in-required" });
    assert.equal(restores, 1);
    assert.equal(sends, 1);
    await body.cancel();
  }
});
