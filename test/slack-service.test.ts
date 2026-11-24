import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { installedExtensions } from "../src/extensions/index.ts";
import { slackProvider } from "../src/extensions/slack/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { createService } from "../src/sdk/index.ts";
import { intakeFixture } from "./support/intake.ts";

test("installed Slack operations use caller bindings, sealed credentials, and surface rate limits once through HTTP and SDK", {
  timeout: 25000,
}, async (t) => {
  assert.ok(
    installedExtensions()
      .packages()
      .some((entry) => entry.id === slackProvider.id),
  );
  const f = await intakeFixture(false, [slackProvider]);
  t.after(() => f.close());
  const name = "slack.chat.post-message";
  const path = `/v1/capabilities/slack/${name}`;
  const credential = "synthetic-slack-service-token";
  const sent: { url: string; authorization: string | undefined; body: unknown }[] = [];
  let failureStatus = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "slack.com") return original(url, init);
    sent.push({
      url: url.href,
      authorization: init.headers.find(([key]) => key.toLowerCase() === "authorization")?.[1],
      body: JSON.parse(String(init.body)),
    });
    return failureStatus
      ? {
          status: failureStatus,
          headers: [["Retry-After", "17"]] as [string, string][],
          body: Readable.from(["not JSON"]),
        }
      : {
          status: 200,
          headers: [] as [string, string][],
          body: Readable.from([
            JSON.stringify({
              ok: true,
              channel: "C1",
              ts: "123.456",
              message: { text: "hello", thread_ts: "100.200" },
            }),
          ]),
        };
  });
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "slack",
      displayName: "Slack integration",
      ownership: "shared",
      authentication: { method: "static" },
      apiHosts: ["https://slack.com/api"],
      credentialPlacement: { kind: "bearer" },
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      credential: { kind: "token", value: credential },
      operations: { [name]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const discovery = await f.call("/v1/discovery", { bearer: f.app.bearer });
  const view = await discovery.json();
  const provider = view.providers.find((entry: { id: string }) => entry.id === "slack");
  assert.equal(provider.operations[0].name, name);
  assert.equal(provider.operations[0].state, "available");
  assert.equal(JSON.stringify(view).includes(credential), false);
  const input = { channel: "C1", text: "hello", thread_ts: "100.200", unfurl_links: false };
  const success = await f.call(path, { bearer: f.app.bearer, body: { input } });
  assert.equal(success.status, 200, await success.clone().text());
  assert.deepEqual(await success.json(), {
    result: {
      ok: true,
      channel: "C1",
      ts: "123.456",
      message: { text: "hello", thread_ts: "100.200" },
    },
  });
  assert.deepEqual(sent, [
    {
      url: "https://slack.com/api/chat.postMessage",
      authorization: `Bearer ${credential}`,
      body: input,
    },
  ]);
  const invalid = await f.call(path, {
    bearer: f.app.bearer,
    body: { input: { ...input, token: "caller-override" } },
  });
  assert.equal(invalid.status, 400);
  const unbound = await f.call("/v1/capabilities/slack/slack.users.list", {
    bearer: f.app.bearer,
    body: { input: {} },
  });
  assert.equal(unbound.status, 404);
  assert.equal(sent.length, 1);
  failureStatus = 429;
  const rateLimit = await f.call(path, { bearer: f.app.bearer, body: { input } });
  assert.equal(rateLimit.status, 429);
  assert.equal(rateLimit.headers.get("retry-after"), "17");
  assert.deepEqual(await rateLimit.json(), {
    error: {
      code: "slack-rate-limited",
      message: "Slack rate limit reached; the operation was not retried",
      retryAfterSeconds: 17,
      upstreamStatus: 429,
      upstream: "may-have-been-sent",
    },
  });
  assert.equal(sent.length, 2);
  const sdkCalls: string[] = [];
  const service = createService({
    origin: f.origin,
    appId: "app-one",
    attribution: {},
    fetch: (async (url, init) => {
      sdkCalls.push(new URL(String(url)).pathname);
      const headers = new Headers(init?.headers);
      headers.set("cookie", `__Host-tdas-restore=${f.app.restoreToken}`);
      return fetch(url, { ...init, headers });
    }) as typeof fetch,
  });
  assert.equal(await service.restore(), true);
  sdkCalls.length = 0;
  await assert.rejects(service.capability("slack", name, input), {
    code: "slack-rate-limited",
    retryAfterSeconds: 17,
    upstreamStatus: 429,
    upstream: "may-have-been-sent",
  });
  assert.deepEqual(sdkCalls, [path]);
  assert.equal(sent.length, 3);
  failureStatus = 410;
  await assert.rejects(service.capability("slack", name, input), {
    status: 502,
    code: "slack-http-error",
    upstreamStatus: 410,
    upstream: "may-have-been-sent",
  });
  const current = await f.call("/v1/admin/definitions/slack").then((response) => response.json());
  const detach = await f.call("/v1/admin/definitions/slack", {
    method: "PATCH",
    body: { expectedVersion: current.definition.version, operations: {} },
  });
  assert.equal(detach.status, 200, await detach.clone().text());
  const detached = await f.call(path, { bearer: f.app.bearer, body: { input } });
  assert.equal(detached.status, 404);
  assert.equal(sent.length, 4);
  assert.equal(
    [...f.lines, ...f.h.lines, ...f.c.lines].some((line) => line.includes(credential)),
    false,
  );
});

test("a Slack incoming webhook bound to a sealed URL returns only the confirmed plain-text acknowledgment", async (t) => {
  const f = await intakeFixture(false, [slackProvider]);
  t.after(() => f.close());
  const operation = "slack.webhooks.post",
    host = "https://hooks.slack.com/services",
    secretPath = "/Tdemo/Bdemo/fake-secret-for-local-test";
  const original = f.h.outbound.request.bind(f.h.outbound);
  let wireCalls = 0,
    reply = "ok";
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.origin !== "https://hooks.slack.com") return original(url, init);
    wireCalls++;
    assert.equal(url.href, host + "/");
    assert.equal(init.rawTarget, "/services" + secretPath);
    assert.equal(init.method, "POST");
    assert.equal(
      init.headers.some(([k]) => k.toLowerCase() === "authorization"),
      false,
    );
    assert.deepEqual(JSON.parse(String(init.body)), { text: "report", thread_ts: "123.456" });
    return { status: 200, headers: [], body: Readable.from([reply]) };
  });
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "hook",
      displayName: "Channel alerts",
      ownership: "shared",
      authentication: { method: "static" },
      apiHosts: [host],
      credentialPlacement: { kind: "webhook-url" },
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      credential: { kind: "token", value: host + secretPath },
      operations: { [operation]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  assert.ok(!(await create.text()).includes(secretPath));
  const call = (input: unknown) =>
    f.call("/v1/capabilities/hook/" + operation, { bearer: f.app.bearer, body: { input } });
  const invalid = await call({ text: "report", channel: "Coverride" });
  assert.equal(invalid.status, 400);
  const input = { text: "report", thread_ts: "123.456" };
  const okay = await call(input);
  assert.equal(okay.status, 200, await okay.clone().text());
  assert.deepEqual(await okay.json(), { result: { accepted: true } });
  reply = secretPath;
  const refused = await call(input);
  assert.equal(refused.status, 502);
  assert.ok(!(await refused.text()).includes(secretPath));
  assert.equal(wireCalls, 2);
  const incompatible = await f.call("/v1/admin/definitions", {
    body: {
      id: "wrong",
      displayName: "Incompatible placement",
      ownership: "shared",
      authentication: { method: "static" },
      apiHosts: [host],
      credentialPlacement: { kind: "bearer" },
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { [operation]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(incompatible.status, 400);
  assert.deepEqual((await incompatible.json()).error.fields, [
    { path: "operations." + operation, rule: "operation-definition-requirements" },
  ]);
  assert.equal(wireCalls, 2);
});
