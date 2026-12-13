import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import test from "node:test";
import Fastify from "fastify";
import { validateDefinition, webhookSchema } from "../src/connections/validation.ts";
import type { Webhook } from "../src/contracts/operator.ts";
import { verifyDelivery } from "../src/events/verification.ts";
import { eventRoutes } from "../src/http/routes/events.ts";
import type { Services } from "../src/http/services.ts";
import { Log } from "../src/platform/log.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/azure-devops-events.json", import.meta.url),
    "utf8",
  ),
);
template.definition.webhook.event.account = [{ literal: "business/project-id" }];
const checked = validateDefinition(
  { ...template.definition, id: "devops-events-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
assert.ok(checked.definition);
const config = checked.definition.webhook as Webhook;
const secret = "synthetic-inbound-password";
const header = `Basic ${Buffer.from(`tdas-hooks:${secret}`).toString("base64")}`;
const body = Buffer.from(
  JSON.stringify({
    id: "unsigned-event-id",
    eventType: "build.complete",
    resource: { id: 123, status: "completed", secret: "removed" },
    resourceContainers: { project: { id: "project-id" } },
    message: { text: "private" },
  }),
);
const now = new Date("2026-01-01");
test("HTTP Basic authenticates with public username and separate signingSecret and projects safe event fields", () => {
  const result = verifyDelivery(config, { headers: { authorization: header }, body, now }, secret);
  assert.equal(result.events[0]?.account, "business/project-id");
  assert.equal(result.events[0]?.type, "build.complete");
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(result).includes(header));
  const retry = verifyDelivery(
    config,
    { headers: { authorization: header }, body, now: new Date("2026-01-02") },
    secret,
  );
  assert.equal(result.events[0]?.id, retry.events[0]?.id);
});
test("Basic rejects missing, wrong, malformed, duplicate and noncanonical credentials without fallback", () => {
  const wrong = Buffer.from("tdas-hooks:wrong").toString("base64");
  const other = Buffer.from(`other:${secret}`).toString("base64");
  for (const authorization of [
    undefined,
    "Bearer " + secret,
    `Basic ${wrong}`,
    `Basic ${other}`,
    "Basic !!!!",
    header + ", " + header,
    header + " ",
    header.replace("Basic ", "Basic\t"),
    [header, header],
    "Basic dGRhcy1ob29rczo=",
  ]) {
    assert.throws(() => verifyDelivery(config, { headers: { authorization }, body, now }, secret));
  }
  assert.throws(() =>
    verifyDelivery(config, { headers: { authorization: header }, body, now }, undefined),
  );
  assert.throws(() =>
    verifyDelivery(
      config,
      {
        headers: { authorization: header },
        rawHeaders: ["Authorization", header, "authorization", header],
        body,
        now,
      },
      secret,
    ),
  );
});
test("Basic config cannot expose Authorization in event selectors or configure an unsigned handshake", () => {
  assert.equal(
    webhookSchema.safeParse({
      ...config,
      handshake: { kind: "query-echo", parameter: "challenge", response: "text" },
    }).success,
    false,
  );
  assert.equal(
    webhookSchema.safeParse({
      ...config,
      event: { ...config.event, id: { header: "Authorization" } },
    }).success,
    false,
  );
  assert.equal(
    webhookSchema.safeParse({
      ...config,
      event: { ...config.event, type: { header: "proxy-authorization" } },
    }).success,
    false,
  );
  for (const verification of [
    { kind: "http-basic", username: "has:colon" },
    { kind: "http-basic", username: "bad\r\nuser" },
    { kind: "http-basic", username: "tdas-hooks", password: secret },
  ])
    assert.equal(webhookSchema.safeParse({ ...config, verification }).success, false);
  assert.ok(!JSON.stringify(checked.definition).includes(secret));
  assert.deepEqual(template.definition.authentication, { method: "none" });
});
test("failure/log records do not disclose the credential or Authorization value", () => {
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  try {
    verifyDelivery(config, { headers: { authorization: header }, body, now }, "wrong");
    assert.fail("must reject");
  } catch (error) {
    log.warn("delivery rejected", { error, authorization: header });
  }
  assert.ok(!lines.join().includes(secret));
  assert.ok(!lines.join().includes(header));
});
test("real ingest HTTP route preserves raw duplicate Authorization evidence before Node normalization", async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) =>
    reply
      .status((error as { status?: number }).status ?? 500)
      .send({ code: (error as { code?: string }).code ?? "error" }),
  );
  let accepted = 0;
  eventRoutes(app, {
    publicOrigin: new URL("https://service.invalid"),
    events: {
      async ingest(_id: string, delivery: Parameters<typeof verifyDelivery>[1]) {
        const outcome = verifyDelivery(config, { ...delivery, now }, secret);
        accepted++;
        return { ...outcome, publish: async () => {} };
      },
    },
  } as unknown as Services);
  await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const port = (app.server.address() as { port: number }).port;
    const send = (headers: string[]) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/v1/events/ingest/devops-events-fixture",
            method: "POST",
            headers: [
              "Host",
              `127.0.0.1:${port}`,
              "Content-Type",
              "application/json",
              "Content-Length",
              String(body.length),
              ...headers,
            ],
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode!, body: text }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    const good = await send(["Authorization", header]);
    assert.equal(good.status, 200, good.body);
    const duplicate = await send(["Authorization", header, "authorization", header]);
    assert.equal(duplicate.status, 401);
    assert.ok(!duplicate.body.includes(secret));
    assert.equal(accepted, 1);
  } finally {
    await app.close();
  }
});
