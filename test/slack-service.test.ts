import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { installedExtensions } from "../src/extensions/index.ts";
import { slackProvider } from "../src/extensions/slack/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { ServiceError as SdkServiceError } from "../src/sdk/index.ts";
import { intakeFixture } from "./support/intake.ts";
import { restorableService } from "./support/sdk.ts";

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
  const name = "slack.slack-lists.download.start";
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
      body: JSON.parse(init.body instanceof Readable ? await text(init.body) : String(init.body)),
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
            JSON.stringify(
              url.pathname.endsWith("/chat.postMessage")
                ? { ok: true, channel: "C1", ts: "123.456" }
                : { ok: true, job_id: "Le123" },
            ),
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
  const input = {
    list_id: "F1234567",
    format: "json",
    include_archived: false,
    include_threads: true,
    include_attachments: false,
  };
  const success = await f.call(path, { bearer: f.app.bearer, body: { input } });
  assert.equal(success.status, 200, await success.clone().text());
  assert.deepEqual(await success.json(), {
    result: { handle: { ...input, job_id: "Le123" } },
  });
  assert.deepEqual(sent, [
    {
      url: "https://slack.com/api/slackLists.download.start",
      authorization: `Bearer ${credential}`,
      body: input,
    },
  ]);
  const invalid = await f.call(path, {
    bearer: f.app.bearer,
    body: { input: { ...input, token: "caller-override" } },
  });
  assert.equal(invalid.status, 400);
  const archived = await f.call("/v1/capabilities/slack/slack.chat.post-message", {
    bearer: f.app.bearer,
    body: { input: {} },
  });
  assert.equal(archived.status, 404);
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
  const service = await restorableService(
    {
      origin: f.origin,
      appId: "app-one",
      attribution: {},
      fetch: (async (url, init) => {
        sdkCalls.push(new URL(String(url)).pathname);
        return fetch(url, init);
      }) as typeof fetch,
    },
    f.operator.cookie,
  );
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
  failureStatus = 0;
  const message = { channel: "C1", text: "hello" };
  const native = await service.fetch("slack", "/chat.postMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  assert.equal(native.status, 200);
  assert.deepEqual(await native.json(), { ok: true, channel: "C1", ts: "123.456" });
  assert.deepEqual(sent[4], {
    url: "https://slack.com/api/chat.postMessage",
    authorization: `Bearer ${credential}`,
    body: message,
  });
  assert.equal(
    [...f.lines, ...f.h.lines, ...f.c.lines].some((line) => line.includes(credential)),
    false,
  );
});

test("List status failures preserve the known export through HTTP and SDK without replay", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [slackProvider]);
  t.after(() => f.close());
  const start = "slack.slack-lists.download.start";
  const get = "slack.slack-lists.download.get";
  const handle = {
    list_id: "F1234567",
    job_id: "Le123",
    format: "csv",
    include_archived: false,
    include_threads: false,
    include_attachments: false,
  };
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "slack",
      displayName: "Slack Lists",
      ownership: "shared",
      authentication: { method: "static" },
      apiHosts: ["https://slack.com/api"],
      credentialPlacement: { kind: "bearer" },
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      credential: { kind: "token", value: "synthetic-list-token" },
      operations: Object.fromEntries(
        [start, get].map((name) => [
          name,
          {
            enabled: true,
            contractMajor: 1,
            options: {},
          },
        ]),
      ),
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  let mode: "interrupted" | "timeout" | "malformed" | "rate-limit" = "interrupted";
  let calls = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "slack.com") return original(url, init);
    calls++;
    assert.equal(init.method, "POST");
    return {
      status: mode === "rate-limit" ? 429 : 200,
      headers: mode === "rate-limit" ? ([["Retry-After", "17"]] as [string, string][]) : [],
      body:
        mode === "interrupted" || mode === "timeout"
          ? Readable.from(
              (async function* () {
                yield '{"ok":true,';
                const failure = new Error("synthetic private stream details");
                if (mode === "timeout") Object.assign(failure, { code: "UND_ERR_BODY_TIMEOUT" });
                throw failure;
              })(),
            )
          : Readable.from(['{"ok":']),
    };
  });
  const path = `/v1/capabilities/slack/${get}`;
  const interrupted = await f.call(path, { bearer: f.app.bearer, body: { input: { handle } } });
  assert.equal(interrupted.status, 502);
  assert.deepEqual((await interrupted.json()).error, {
    code: "upstream-interrupted",
    message: "The connection to Slack failed",
    upstream: "may-have-been-sent",
    confirmedResource: { kind: "slack-list-export", id: handle.job_id },
  });
  assert.equal(calls, 1);
  const service = await restorableService(
    { origin: f.origin, appId: "app-one" },
    f.operator.cookie,
  );
  assert.equal(await service.restore(), true);
  for (const [failure, code, status] of [
    ["interrupted", "upstream-interrupted", 502],
    ["timeout", "upstream-timeout", 504],
    ["malformed", "slack-invalid-response", 502],
    ["rate-limit", "slack-rate-limited", 429],
  ] as const) {
    mode = failure;
    const before: number = calls;
    await assert.rejects(service.capability("slack", get, { handle }), (error) => {
      assert.ok(error instanceof SdkServiceError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(error.upstream, "may-have-been-sent");
      assert.deepEqual(error.confirmedResource, {
        kind: "slack-list-export",
        id: handle.job_id,
      });
      assert.equal(String(error).includes("private stream details"), false);
      if (failure === "rate-limit") {
        assert.equal(error.upstreamStatus, 429);
        assert.equal(error.retryAfterSeconds, 17);
      }
      return true;
    });
    assert.equal(calls, before + 1);
  }
  mode = "interrupted";
  const before = calls;
  await assert.rejects(service.capability("slack", start, { list_id: handle.list_id }), (error) => {
    assert.ok(error instanceof SdkServiceError);
    assert.equal(error.code, "upstream-interrupted");
    assert.equal(error.confirmedResource, undefined);
    assert.equal(String(error).includes("private stream details"), false);
    return true;
  });
  assert.equal(calls, before + 1);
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

test("Slack report uploads route preparation and completion with a sealed token, transfer bytes without it, and preserve the file ID in SDK errors", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [slackProvider]);
  t.after(() => f.close());
  const name = "slack.files.upload-report",
    token = "synthetic-file-token",
    secret = "synthetic-upload-ticket";
  const create = await f.call("/v1/admin/definitions", {
    body: {
      id: "reporting",
      displayName: "Reporting",
      ownership: "shared",
      authentication: { method: "static" },
      apiHosts: ["https://slack.com/api", "https://files.slack.com"],
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: token },
      scopes: [],
      audience: [f.siteId],
      enabled: true,
      operations: { [name]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const calls: string[] = [];
  let mode: "success" | "bad-url" | "transfer-limit" | "completion-mismatch" = "success";
  let text = "Stage,Count\nÅpen,3\n";
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (!["files.slack.com", "slack.com"].includes(url.hostname)) return original(url, init);
    calls.push(url.hostname + url.pathname);
    assert.equal(init.method, "POST");
    const headers = Object.fromEntries(init.headers);
    if (url.hostname === "files.slack.com") {
      assert.equal(headers.authorization, undefined);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers["content-type"], "application/octet-stream");
      assert.deepEqual(init.body, Buffer.from(text));
      assert.equal(init.rawTarget, "/upload/v1/report?ticket=" + secret);
      return {
        status: mode === "transfer-limit" ? 429 : 200,
        headers: mode === "transfer-limit" ? ([["retry-after", "4"]] as [string, string][]) : [],
        body: Readable.from(["OK"]),
      };
    }
    assert.equal(headers.authorization, "Bearer " + token);
    let result: unknown;
    if (url.pathname === "/api/files.getUploadURLExternal") {
      const q = new URLSearchParams(String(init.body));
      assert.equal(q.get("length"), String(Buffer.byteLength(text)));
      assert.equal(q.get("filename"), "pipeline.csv");
      result = {
        ok: true,
        file_id: "F123",
        upload_url:
          mode === "bad-url"
            ? "https://files.slack.com/upload/v1/%2e%2e/other?ticket=" + secret
            : "https://files.slack.com/upload/v1/report?ticket=" + secret,
      };
    } else {
      assert.equal(url.pathname, "/api/files.completeUploadExternal");
      assert.deepEqual(JSON.parse(String(init.body)), {
        files: [{ id: "F123", title: "Pipeline" }],
        channel_id: "C10",
        thread_ts: "100.123",
        initial_comment: "Today",
      });
      result = {
        ok: true,
        files: [{ id: mode === "completion-mismatch" ? "F999" : "F123", title: "Pipeline" }],
      };
    }
    return { status: 200, headers: [], body: Readable.from([JSON.stringify(result)]) };
  });
  const service = await restorableService(
    {
      origin: f.origin,
      appId: "app-one",
      attribution: {},
    },
    f.operator.cookie,
  );
  assert.equal(await service.restore(), true);
  const common = {
    filename: "pipeline.csv",
    title: "Pipeline",
    channel_id: "C10",
    thread_ts: "100.123",
    initial_comment: "Today",
  };
  const input = { ...common, content: { encoding: "utf8", data: text } };
  assert.deepEqual(await service.capability("reporting", name, input), {
    file_id: "F123",
    title: "Pipeline",
  });
  assert.deepEqual(
    await service.capability("reporting", name, {
      ...common,
      content: { encoding: "base64", data: Buffer.from(text).toString("base64") },
    }),
    { file_id: "F123", title: "Pipeline" },
  );
  for (const encoding of ["utf8", "base64"] as const) {
    // The operation accepts 2 MiB decoded, independent of the fixture's small Job caps.
    // Escaped UTF-8 and base64 both need more JSON bytes than the file itself.
    text = "\t".repeat(2 * 1024 * 1024);
    const data = encoding === "utf8" ? text : Buffer.from(text).toString("base64");
    assert.deepEqual(
      await service.capability("reporting", name, { ...common, content: { encoding, data } }),
      { file_id: "F123", title: "Pipeline" },
    );
  }
  calls.length = 0;
  await assert.rejects(
    service.capability("reporting", name, {
      ...common,
      content: { encoding: "utf8", data: "é".repeat(1024 * 1024 + 1) },
    }),
    { status: 413, code: "slack-upload-too-large" },
  );
  assert.equal(calls.length, 0);
  text = input.content.data;
  for (const [failure, count, code] of [
    ["bad-url", 1, "slack-upload-destination-invalid"],
    ["transfer-limit", 2, "slack-upload-transfer-unconfirmed"],
    ["completion-mismatch", 3, "slack-upload-completion-unconfirmed"],
  ] as const) {
    mode = failure;
    calls.length = 0;
    await assert.rejects(service.capability("reporting", name, input), {
      code,
      upstream: "may-have-been-sent",
      confirmedResource: { kind: "slack-file", id: "F123" },
      ...(mode === "transfer-limit"
        ? { status: 429, retryAfterSeconds: 4, upstreamStatus: 429 }
        : {}),
    });
    assert.equal(calls.length, count);
  }
  calls.length = 0;
  for (const edit of [
    { content: { encoding: "base64", data: "$bad" } },
    { filename: "../report.csv" },
    { channel_id: undefined },
    { upload_url: "https://other.invalid" },
  ])
    await assert.rejects(service.capability("reporting", name, { ...input, ...edit }), {
      status: 400,
    });
  assert.equal(calls.length, 0);
  const seen = f.h.lines.join("\n");
  assert.ok(!seen.includes(secret) && !seen.includes(token));
});
