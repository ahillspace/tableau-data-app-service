import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { EVENT_INGRESS_BYTES } from "../src/http/routes/events.ts";
import { intakeFixture } from "./support/intake.ts";

test("disabled Events rejects ingress before waiting for an ordinary request body", async () => {
  const f = await intakeFixture();
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request(
        `${f.origin}/v1/events/ingest/fixture`,
        { method: "POST", headers: { "content-length": "5" } },
        (res) => {
          assert.equal(res.statusCode, 404);
          res.resume();
          res.once("end", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.once("error", reject);
      req.setTimeout(1000, () => req.destroy(new Error("disabled ingress waited for body")));
      req.flushHeaders();
    });
  } finally {
    await f.close();
  }
});

test("enabled Events refuses an over-budget declared delivery before collecting its bytes", async () => {
  const f = await intakeFixture();
  try {
    // A route-local fixture mounts the production parser and no event business handler is invoked.
    const { eventRoutes } = await import("../src/http/routes/events.ts");
    const { default: Fastify } = await import("fastify");
    const app = Fastify();
    eventRoutes(app, { events: {} } as never);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/events/ingest/fixture",
        headers: {
          "content-length": String(EVENT_INGRESS_BYTES + 1),
          "content-type": "application/json",
        },
      });
      assert.equal(response.statusCode, 413);
    } finally {
      await app.close();
    }
  } finally {
    await f.close();
  }
});

test("a client disconnecting during stream admission closes the admitted subscription", async () => {
  const { eventRoutes } = await import("../src/http/routes/events.ts");
  const { default: Fastify } = await import("fastify");
  const app = Fastify();
  const admitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let responseClosed: Promise<void> | undefined;
  app.addHook("onRequest", async (_request, reply) => {
    responseClosed = new Promise((resolve) => reply.raw.once("close", resolve));
  });
  eventRoutes(app, {
    identity: { authenticate: async () => ({ identityId: "viewer" }) },
    events: {
      open: async () => {
        admitted.resolve();
        await release.promise;
        return { close: () => closed.resolve() };
      },
    },
  } as never);
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const req = request(`${origin}/v1/events/stream?definitions=fixture`);
    req.on("error", () => {});
    req.end();
    await admitted.promise;
    req.destroy();
    await responseClosed;
    release.resolve();
    await closed.promise;
  } finally {
    release.resolve();
    await app.close();
  }
});
