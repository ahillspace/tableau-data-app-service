import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { type TestContext, test } from "node:test";
import { templates } from "../src/catalog/index.ts";
import type { Webhook } from "../src/contracts/operator.ts";
import type { ServiceEvent } from "../src/events/types.ts";
import { type IntakeHarness, IntakeProvider, intakeHarness } from "./support/intake-providers.ts";
import { restorableService } from "./support/sdk.ts";

const SECRET = "synthetic-inbound-verification-secret";

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture(t: TestContext) {
  const provider = await new IntakeProvider().start();
  t.after(() => provider.close());
  const h = await intakeHarness(provider, true);
  t.after(() => h.close());
  const other = await h.replica();
  await until(() => Boolean(h.events?.ready && other.events?.ready), "both Redis replicas");
  return { provider, h, other };
}

/** Read the actual authenticated SSE route on another API replica. */
async function stream(t: TestContext, h: IntakeHarness, origin: string, id: string) {
  const abort = new AbortController();
  const response = await fetch(`${origin}/v1/events/stream?definitions=${id}`, {
    headers: { "Tableau-Service-Authorization": `Bearer ${h.app.bearer}` },
    signal: abort.signal,
  });
  assert.equal(response.status, 200, response.ok ? id : `${id}: ${await response.text()}`);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const events: ServiceEvent[] = [],
    failures: unknown[] = [];
  let opened = false;
  const pump = (async () => {
    let pending = "";
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        opened = true;
        let end = pending.indexOf("\n\n");
        while (end >= 0) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (frame.split("\n").includes("event: event")) {
            const data = frame.split("\n").find((line) => line.startsWith("data: "));
            assert.ok(data);
            events.push(JSON.parse(data.slice(6)));
          }
          end = pending.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) failures.push(error);
    }
  })();
  t.after(async () => {
    abort.abort();
    await reader.cancel().catch(() => {});
    await pump;
  });
  await until(() => opened, "SSE initial frame");
  return { events, failures };
}

function eventConfig(verification: Webhook["verification"]): Webhook {
  return {
    verification,
    event: {
      id: { json: ["id"] },
      type: { json: ["type"] },
      account: [{ json: ["account"] }],
    },
  };
}

function signed(
  kind: "slack" | "github" | "stripe",
  body: Buffer,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  const hmac = createHmac("sha256", SECRET);
  if (kind === "slack")
    return {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${hmac.update(`v0:${timestamp}:`).update(body).digest("hex")}`,
    };
  if (kind === "github")
    return { "x-hub-signature-256": `sha256=${hmac.update(body).digest("hex")}` };
  return {
    "stripe-signature": `t=${timestamp},v1=${"0".repeat(64)},v0=ignored,v1=${hmac.update(`${timestamp}.`).update(body).digest("hex")}`,
  };
}

const verifiers: Record<"slack" | "github" | "stripe", Webhook["verification"]> = {
  slack: {
    kind: "hmac",
    algorithm: "sha256",
    header: "X-Slack-Signature",
    prefix: "v0=",
    encoding: "hex",
    timestamp: { header: "X-Slack-Request-Timestamp", toleranceSeconds: 300 },
    parts: [{ literal: "v0:" }, { timestamp: true }, { literal: ":" }, { rawBody: true }],
  },
  github: {
    kind: "hmac",
    algorithm: "sha256",
    header: "X-Hub-Signature-256",
    prefix: "sha256=",
    encoding: "hex",
    parts: [{ rawBody: true }],
  },
  stripe: {
    kind: "compound-hmac",
    algorithm: "sha256",
    header: "Stripe-Signature",
    timestampKey: "t",
    signatureKey: "v1",
    encoding: "hex",
    separator: ".",
    toleranceSeconds: 300,
  },
};

for (const format of ["json", "signed-form", "plain-form"] as const) {
  test(`${format} webhook text rejects malformed UTF-8 before publication`, {
    timeout: 20_000,
  }, async (t) => {
    const { h, other } = await fixture(t);
    const webhook = eventConfig(verifiers.github);
    webhook.event.payload = { fields: { text: ["text"] } };
    if (format !== "json") {
      webhook.verification = {
        kind: "hmac",
        algorithm: "sha256",
        header: "X-Hub-Signature-256",
        prefix: "sha256=",
        encoding: "hex",
        parts: [{ rawBody: true }],
        form: {
          ...(format === "signed-form" ? { jsonParameter: "payload" } : {}),
          fields: { id: ["id"], type: ["type"], account: ["account"], text: ["text"] },
        },
      };
    }
    await h.create(h.definition(format, { webhook, secrets: { signingSecret: SECRET } }));
    const received = await stream(t, h, other.origin, format);
    const bodyFor = (text: string) => {
      const value = { id: text, type: "updated", account: "fixture", text };
      return Buffer.from(
        format === "json"
          ? JSON.stringify(value)
          : new URLSearchParams(
              format === "signed-form" ? { payload: JSON.stringify(value) } : value,
            ).toString(),
      );
    };
    const post = (body: Buffer) =>
      h.request(`/v1/events/ingest/${format}`, {
        method: "POST",
        headers: {
          "content-type":
            format === "json" ? "application/json" : "application/x-www-form-urlencoded",
          ...signed("github", body),
        },
        body: new Uint8Array(body),
      });
    for (const invalid of ["E9", "EA", "C3", "C0%AF", "ED%A0%80", "F4%90%80%80"]) {
      const base = bodyFor("cafINVALID").toString();
      const percentEncoded = base.replaceAll("INVALID", `%${invalid}`);
      const malformed =
        format === "json"
          ? Buffer.from(
              percentEncoded.replace(/%([0-9a-f]{2})/gi, (_match, hex) =>
                String.fromCharCode(Number.parseInt(hex, 16)),
              ),
              "latin1",
            )
          : Buffer.from(percentEncoded);
      const refused = await post(malformed);
      assert.equal(refused.status, 400, `${invalid}: ${await refused.clone().text()}`);
      assert.equal((await refused.json()).error.code, "event-invalid");
      if (format !== "json") {
        const raw = Buffer.from(
          percentEncoded.replace(/%([0-9a-f]{2})/gi, (_match, hex) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
          ),
          "latin1",
        );
        assert.equal((await post(raw)).status, 400);
      }
    }
    if (format !== "json") {
      for (const parameter of ["bad%E9=ignored", "ignored=bad%EA"]) {
        const malformed = Buffer.concat([bodyFor("unpublished"), Buffer.from(`&${parameter}`)]);
        assert.equal((await post(malformed)).status, 400);
      }
    }
    const texts = ["café", "cafê", "caf�", "Revenue + costs & tax=50% ☃", "%E9 %EA % +"];
    for (const text of texts) assert.equal((await post(bodyFor(text))).status, 200);
    if (format !== "json") {
      const mixed = Buffer.from(
        bodyFor("mixed-café").toString().replaceAll("%C3", "\xc3"),
        "latin1",
      );
      assert.equal((await post(mixed)).status, 200);
      texts.push("mixed-café");
      const literalPercent = Buffer.from(
        bodyFor("literal-%oops").toString().replaceAll("%25", "%"),
      );
      assert.equal((await post(literalPercent)).status, 200);
      texts.push("literal-%oops");
    }
    await until(() => received.events.length >= texts.length, "valid text events");
    assert.deepEqual(
      received.events.map((event) => event.id),
      texts,
    );
    assert.deepEqual(
      received.events.map((event) => event.payload),
      texts.map((text) => ({ text })),
    );
    assert.deepEqual(received.failures, []);
  });
}

for (const format of ["json", "signed-form"] as const) {
  test(`${format} webhook integers retain their identity in SDK callbacks across Redis replicas`, {
    timeout: 20_000,
  }, async (t) => {
    const { h, other } = await fixture(t);
    const webhook = eventConfig(verifiers.github);
    webhook.event.payload = {
      fields: { row: ["row"], safe: ["safe"], fraction: ["fraction"], label: ["label"] },
    };
    if (format === "signed-form") {
      webhook.verification = {
        kind: "hmac",
        algorithm: "sha256",
        header: "X-Hub-Signature-256",
        prefix: "sha256=",
        encoding: "hex",
        parts: [{ rawBody: true }],
        form: {
          jsonParameter: "payload",
          fields: {
            id: ["id"],
            type: ["type"],
            account: ["account"],
            row: ["row"],
            safe: ["safe"],
            fraction: ["fraction"],
            label: ["label"],
          },
        },
      };
    }
    await h.create(h.definition(format, { webhook, secrets: { signingSecret: SECRET } }));
    const service = await restorableService(
      { origin: other.origin, appId: "integer-events", attribution: {} },
      h.signInCookie,
    );
    assert.equal(await service.restore(), true);
    const events: ServiceEvent[] = [];
    const failures: string[] = [];
    let opened = false;
    const subscription = service.events.subscribe([format], (event) => events.push(event), {
      onLoss(reason) {
        if (reason === "stream-start") opened = true;
      },
      onEnd(reason) {
        failures.push(reason);
      },
    });
    t.after(() => subscription.close());
    await until(() => opened, "SDK event subscription");
    const identifiers = [
      "9007199254740992",
      "9007199254740993",
      "-9007199254740993",
      "123456789012345678901234567890",
      "9.007199254740993e15",
      "9".repeat(400),
      "1e400",
    ];
    for (const id of identifiers) {
      const json = `{"id":${id},"type":"updated","account":${id},"row":{"id":${id},"values":[${id},7]},"safe":9007199254740991,"fraction":1.25,"label":"9007199254740993","unselected":"omit"}`;
      const body = Buffer.from(
        format === "json" ? json : new URLSearchParams({ payload: json }).toString(),
      );
      const accepted = await h.request(`/v1/events/ingest/${format}`, {
        method: "POST",
        headers: {
          "content-type":
            format === "json" ? "application/json" : "application/x-www-form-urlencoded",
          ...signed("github", body),
        },
        body,
      });
      assert.equal(accepted.status, 200);
    }
    await until(() => events.length === identifiers.length, "all integer SDK callbacks");
    assert.deepEqual(
      events.map((event) => event.id),
      identifiers,
    );
    assert.deepEqual(
      events.map((event) => event.account),
      identifiers,
    );
    for (const [index, event] of events.entries()) {
      assert.deepEqual(event.payload, {
        row: { id: identifiers[index], values: [identifiers[index], 7] },
        safe: 9007199254740991,
        fraction: 1.25,
        label: "9007199254740993",
      });
    }
    assert.deepEqual(failures, []);
  });
}

for (const kind of ["slack", "github", "stripe"] as const) {
  test(`${kind} verifies original HTTP bytes and fans out one safe event across real Redis replicas`, {
    timeout: 20_000,
  }, async (t) => {
    const { h, other } = await fixture(t);
    await h.create(
      h.definition(kind, {
        webhook: eventConfig(verifiers[kind]),
        secrets: { signingSecret: SECRET },
      }),
    );
    const received = await stream(t, h, other.origin, kind);
    const body = Buffer.from(
      `{\r\n "id": "${kind}-one", "type":"message", "account":"fixture-account", "text":"snowman ☃ and \\u0061", "token":"synthetic-business-token"\n}\n`,
    );
    const forged = await h.request(`/v1/events/ingest/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signed(kind, body) },
      body: Buffer.from(JSON.stringify(JSON.parse(body.toString()))),
    });
    assert.equal(forged.status, 401, "reserialization changes the verified bytes");
    if (kind !== "github") {
      for (const offset of [-1000, 1000]) {
        const timestamp = String(Math.floor(Date.now() / 1000) + offset);
        const refused = await h.request(`/v1/events/ingest/${kind}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...signed(kind, body, timestamp) },
          body,
        });
        assert.equal(refused.status, 401);
        assert.equal((await refused.json()).error.code, "event-too-old");
      }
    }
    if (kind === "stripe") {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const header = signed(kind, body, timestamp)["stripe-signature"];
      const ambiguous = await h.request(`/v1/events/ingest/${kind}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": `${header},t=${timestamp}`,
        },
        body,
      });
      assert.equal(ambiguous.status, 401);
    }
    const accepted = await h.request(`/v1/events/ingest/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signed(kind, body) },
      body,
    });
    assert.equal(accepted.status, 200);
    await until(() => received.events.length === 1, "one verified business event");
    const event = received.events[0];
    assert.ok(event);
    assert.equal(event.id, `${kind}-one`);
    assert.equal(event.type, "message");
    assert.equal(event.account, "fixture-account");
    assert.equal((event.payload as Record<string, unknown>).text, "snowman ☃ and a");
    assert.equal((event.payload as Record<string, unknown>).token, "synthetic-business-token");
    assert.deepEqual(received.failures, []);
    await h.assertSafe([SECRET], [await forged.text(), JSON.stringify(received.events)]);
  });
}

test("verified Slack JSON challenges never fan out, while later business events do", {
  timeout: 20_000,
}, async (t) => {
  const { h, other } = await fixture(t);
  const webhook = eventConfig(verifiers.slack);
  webhook.handshake = {
    kind: "verified-json-echo",
    when: { path: ["type"], equals: "url_verification" },
    value: ["challenge"],
    response: "json",
    responseKey: "challenge",
  };
  await h.create(h.definition("slack-challenge", { webhook, secrets: { signingSecret: SECRET } }));
  const received = await stream(t, h, other.origin, "slack-challenge");
  const challenge = Buffer.from(
    '{ "id":"must-not-publish", "type":"url_verification", "account":"fixture-account", "challenge":"synthetic-challenge" }\n',
  );
  const invalid = await h.request("/v1/events/ingest/slack-challenge", {
    method: "POST",
    headers: { "content-type": "application/json", "x-slack-signature": "v0=invalid" },
    body: challenge,
  });
  assert.equal(invalid.status, 401);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await h.request("/v1/events/ingest/slack-challenge", {
      method: "POST",
      headers: { "content-type": "application/json", ...signed("slack", challenge) },
      body: challenge,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { challenge: "synthetic-challenge" });
  }
  const business = Buffer.from(
    '{"id":"after-challenge","type":"message","account":"fixture-account"}',
  );
  assert.equal(
    (
      await h.request("/v1/events/ingest/slack-challenge", {
        method: "POST",
        headers: { "content-type": "application/json", ...signed("slack", business) },
        body: business,
      })
    ).status,
    200,
  );
  await until(
    () => received.events.some((e) => e.id === "after-challenge"),
    "business event after challenges",
  );
  assert.deepEqual(
    received.events.map((e) => e.id),
    ["after-challenge"],
  );
  await h.assertSafe([SECRET], [JSON.stringify(received.events), await invalid.text()]);
});

test("Graph basic clientState validates entire batches, strips every secret and treats query echo as handshake only", {
  timeout: 20_000,
}, async (t) => {
  const { h, other } = await fixture(t);
  await h.create(
    h.definition("graph", {
      secrets: { signingSecret: SECRET },
      webhook: {
        verification: { kind: "body-secret", batch: ["value"], secret: ["clientState"] },
        handshake: { kind: "query-echo", parameter: "validationToken", response: "text" },
        event: {
          batch: ["value"],
          id: { json: ["id"] },
          type: { json: ["changeType"] },
          account: [{ json: ["tenantId"] }],
          omit: [["internal"]],
        },
      },
    }),
  );
  const received = await stream(t, h, other.origin, "graph");
  const item = (id: string, clientState = SECRET) => ({
    id,
    changeType: "updated",
    tenantId: "synthetic-tenant",
    clientState,
    token: "synthetic-business-token",
    internal: "synthetic-explicitly-omitted",
    resourceData: { id: `resource-${id}` },
  });
  const handshake = await h.request(
    "/v1/events/ingest/graph?validationToken=validation%20%2B%20token%26",
    { method: "POST", json: { value: [item("never-handshake-event")] } },
  );
  assert.equal(handshake.status, 200);
  assert.equal(handshake.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(handshake.headers.get("cache-control"), "no-store");
  assert.equal(handshake.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await handshake.text(), "validation + token&");
  const mixed = await h.request("/v1/events/ingest/graph", {
    method: "POST",
    json: {
      value: [
        item("must-not-partially-publish"),
        item("wrong-secret", "synthetic-wrong-client-state"),
      ],
    },
  });
  assert.equal(mixed.status, 401);
  const excessive = await h.request("/v1/events/ingest/graph", {
    method: "POST",
    json: { value: Array.from({ length: 1001 }, (_, index) => item(`excess-${index}`)) },
  });
  assert.equal(excessive.status, 400);
  const normal = await h.request("/v1/events/ingest/graph", {
    method: "POST",
    json: { value: [item("one"), item("two")] },
  });
  assert.equal(normal.status, 200);
  await until(() => received.events.length === 2, "both Graph events");
  assert.deepEqual(
    received.events.map((e) => e.id),
    ["one", "two"],
  );
  for (const event of received.events) {
    assert.equal(event.type, "updated");
    assert.equal(event.account, "synthetic-tenant");
    assert.equal("clientState" in (event.payload as Record<string, unknown>), false);
    assert.equal("internal" in (event.payload as Record<string, unknown>), false);
    assert.equal((event.payload as Record<string, unknown>).token, "synthetic-business-token");
    assert.deepEqual((event.payload as Record<string, unknown>).resourceData, {
      id: `resource-${event.id}`,
    });
  }
  assert.deepEqual(received.failures, []);
  await h.assertSafe(
    [SECRET, "synthetic-wrong-client-state", "synthetic-explicitly-omitted"],
    [await mixed.text(), await excessive.text(), JSON.stringify(received.events)],
  );
});

test("a missing webhook secret refuses business ingress without blocking native credentials", {
  timeout: 20_000,
}, async (t) => {
  const { provider, h } = await fixture(t);
  const view = await h.create(
    h.definition("native-independent", {
      authentication: { method: "static" },
      credential: { kind: "token", value: "synthetic-native-credential" },
      webhook: eventConfig(verifiers.github),
    }),
  );
  assert.equal(view.setup.state, "ready");
  assert.deepEqual(view.setup.missing, []);
  provider.expect("/native", (r) =>
    assert.ok(r.headers.authorization === "Bearer synthetic-native-credential"),
  );
  assert.equal((await h.native("native-independent")).status, 200);
  const response = await h.request("/v1/events/ingest/native-independent", {
    method: "POST",
    json: { id: "missing-secret", type: "message", account: "fixture" },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "events-not-configured");
  provider.assertComplete();
});

for (const id of ["slack-bot", "slack-user"]) {
  test(`${id} catalog map omits only the configured envelope token during real ingress`, {
    timeout: 20_000,
  }, async (t) => {
    const { h, other } = await fixture(t);
    const template = templates.find((entry) => entry.id === id);
    assert.ok(template?.definition.webhook);
    const definitionId = `catalog-${id}`;
    await h.create(
      h.definition(definitionId, {
        webhook: template.definition.webhook,
        secrets: { signingSecret: SECRET },
      }),
    );
    const received = await stream(t, h, other.origin, definitionId);
    const body = Buffer.from(
      JSON.stringify({
        type: "event_callback",
        event_id: definitionId,
        team_id: "fixture-team",
        token: "synthetic-legacy-envelope",
        event: { type: "message", token: "synthetic-nested-business-token" },
      }),
    );
    const accepted = await h.request(`/v1/events/ingest/${definitionId}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signed("slack", body) },
      body,
    });
    assert.equal(accepted.status, 200);
    await until(() => received.events.length === 1, "catalog-configured Slack event");
    const payload = received.events[0]!.payload as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, "token"), false);
    assert.equal(
      (payload.event as Record<string, unknown>).token,
      "synthetic-nested-business-token",
    );
    await h.assertSafe([SECRET, "synthetic-legacy-envelope"], [JSON.stringify(received.events)]);
  });
}

test("Slack signed commands and block actions acknowledge empty and fan out only selected fields", {
  timeout: 25000,
}, async (t) => {
  const { h, other } = await fixture(t);
  const callbackSecret = "synthetic-callback-authority";
  const formTemplates = ["slack-commands", "slack-actions"];
  for (const slug of formTemplates) {
    const template = templates.find((t) => t.id === slug);
    assert.ok(template?.definition.webhook);
    await h.create(
      h.definition(slug, {
        ...template.definition,
        audience: [h.siteId],
        secrets: { signingSecret: SECRET },
      }),
    );
  }
  for (const slug of formTemplates) {
    const received = await stream(t, h, other.origin, slug);
    const isCommand = slug === "slack-commands";
    const payload = {
      type: "block_actions",
      token: callbackSecret,
      team: { id: "T1" },
      user: { id: "U1" },
      channel: { id: "C1" },
      actions: [{ action_id: "review", value: "q+1" }],
      api_app_id: "A1",
      container: { message_ts: "42.01" },
      trigger_id: callbackSecret,
      response_url: callbackSecret,
      bot_access_token: callbackSecret,
      message: { text: "private message" },
      state: { values: { secret: "private state" } },
    };
    const form = new URLSearchParams(
      isCommand
        ? {
            command: "/report",
            text: "Revenue + costs ☃",
            api_app_id: "A1",
            user_id: "U1",
            channel_id: "C1",
            team_id: "T1",
            token: callbackSecret,
            trigger_id: callbackSecret,
            response_url: callbackSecret,
          }
        : { payload: JSON.stringify(payload) },
    );
    const body = Buffer.from(form.toString());
    const post = (
      data: Buffer,
      signature = body,
      mime = "application/x-www-form-urlencoded; charset=UTF-8",
    ) =>
      h.request("/v1/events/ingest/" + slug, {
        method: "POST",
        headers: { "content-type": mime, ...signed("slack", signature) },
        body: new Uint8Array(data),
      });
    assert.equal((await post(Buffer.concat([body, Buffer.from("x")]))).status, 401);
    assert.equal((await post(body, body, "application/json")).status, 415);
    const bad = Buffer.from(
      isCommand
        ? form.toString() + "&command=%2Fsecond"
        : new URLSearchParams({
            payload: JSON.stringify({ ...payload, type: "view_submission" }),
          }).toString(),
    );
    assert.equal((await post(bad, bad)).status, 400);
    const accepted = await post(body);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal(await accepted.text(), "");
    await until(() => received.events.length === 1, "projected signed Slack form event");
    const event = received.events[0]!;
    assert.equal(event.type, isCommand ? "slash_command" : "block_actions");
    assert.equal(event.account, "T1");
    const fields = isCommand
      ? { command: "/report", text: "Revenue + costs ☃" }
      : { actions: payload.actions, messageTs: "42.01" };
    assert.deepEqual(event.payload, {
      ...fields,
      workspaceId: "T1",
      channelId: "C1",
      userId: "U1",
      appId: "A1",
    });
    await h.assertSafe(
      [SECRET, callbackSecret, "private message", "private state"],
      [JSON.stringify(received.events)],
    );
  }
});

test("GitHub and Linear receivers publish selected change metadata, and Linear enforces its signed body timestamp", {
  timeout: 25000,
}, async (t) => {
  const { h, other } = await fixture(t);
  const now = Date.now(),
    sensitive = "private synthetic content";
  const receivers = ["github-events", "linear-events"];
  for (const slug of receivers) {
    const template = templates.find((x) => x.id === slug);
    assert.ok(template?.definition.webhook);
    await h.create(
      h.definition(slug, {
        ...template.definition,
        audience: [h.siteId],
        secrets: { signingSecret: SECRET },
      }),
    );
  }
  for (const slug of receivers) {
    const s = await stream(t, h, other.origin, slug);
    const github = slug === "github-events";
    const data = github
      ? {
          action: "opened",
          repository: { id: 10, full_name: "demo/reports" },
          issue: { number: 8, body: sensitive },
          sender: { email: sensitive },
        }
      : {
          action: "update",
          type: "Issue",
          organizationId: "org-1",
          data: { id: "issue-1", teamId: "team-1", description: sensitive },
          updatedFrom: { description: sensitive },
          actor: { id: "actor-1", email: sensitive },
          webhookTimestamp: now,
        };
    const post = (value: unknown, signBytes?: Buffer) => {
      const body = Buffer.from(JSON.stringify(value, null, 2));
      const sig = createHmac("sha256", SECRET)
        .update(signBytes ?? body)
        .digest("hex");
      const headers: Record<string, string> = github
        ? { "x-github-event": "issues", "x-hub-signature-256": "sha256=" + sig }
        : {
            "linear-event": "untrusted-header-label",
            "linear-delivery": "delivery-1",
            "linear-signature": sig,
            "linear-timestamp": String(now),
          };
      return h.request("/v1/events/ingest/" + slug, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: new Uint8Array(body),
      });
    };
    assert.equal((await post(data, Buffer.from("other"))).status, 401);
    if (!github) {
      for (const time of [now - 65000, now + 65000, String(now), null]) {
        const response = await post({ ...data, webhookTimestamp: time });
        assert.equal(response.status, 401);
        assert.ok(!(await response.text()).includes(sensitive));
      }
    }
    const result = await post(data);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "");
    await until(() => s.events.length === 1, "repository or workspace change");
    const event = s.events[0]!;
    assert.equal(event.account, github ? "demo/reports" : "org-1");
    assert.equal(event.type, github ? "issues" : "Issue");
    assert.deepEqual(
      event.payload,
      github
        ? { action: "opened", repositoryId: 10, repository: "demo/reports", issueNumber: 8 }
        : {
            action: "update",
            entityId: "issue-1",
            teamId: "team-1",
            actorId: "actor-1",
            organizationId: "org-1",
            webhookTimestamp: now,
          },
    );
    if (!github) assert.equal(event.id, "delivery-1");
    await h.assertSafe([SECRET, sensitive], [JSON.stringify(s.events)]);
  }
});

test("one Slack interactivity URL acknowledges five signed callback types and projects only joined identifiers across replicas", {
  timeout: 25000,
}, async (t) => {
  const { h, other } = await fixture(t);
  const id = "slack-interactivity";
  const template = templates.find((row) => row.id === id);
  assert.ok(template?.definition.webhook);
  await h.create(
    h.definition(id, {
      ...template.definition,
      audience: [h.siteId],
      secrets: { signingSecret: SECRET },
    }),
  );
  const received = await stream(t, h, other.origin, id);
  const hidden = "private-synthetic-response-and-view-state";
  const post = (type: string, extra: Record<string, unknown>, valid = true) => {
    const body = Buffer.from(
      new URLSearchParams({
        payload: JSON.stringify({
          type,
          team: { id: "T2" },
          user: { id: "U2" },
          api_app_id: "A2",
          trigger_id: hidden,
          response_url: hidden,
          ...extra,
        }),
      }).toString(),
    );
    return h.request("/v1/events/ingest/" + id, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signed("slack", valid ? body : Buffer.from("modified")),
      },
      body: new Uint8Array(body),
    });
  };
  assert.equal((await post("block_suggestion", {})).status, 400);
  assert.equal((await post("shortcut", { callback_id: "refresh" }, false)).status, 401);
  const samples: [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "block_actions",
      {
        actions: [{ action_id: "refresh", block_id: "summary", value: hidden }],
        container: { message_ts: "25.03" },
      },
      { actionId: "refresh", blockId: "summary", containerMessageTs: "25.03" },
    ],
    ["shortcut", { callback_id: "new_report" }, { shortcutId: "new_report" }],
    [
      "message_action",
      {
        callback_id: "tag_report",
        channel: { id: "C9" },
        message_ts: "24.01",
        message: { text: hidden },
      },
      { shortcutId: "tag_report", channelId: "C9", messageTs: "24.01" },
    ],
    [
      "view_submission",
      {
        view: {
          id: "V2",
          callback_id: "filter",
          state: { values: { secret: hidden } },
          private_metadata: hidden,
        },
      },
      { viewId: "V2", viewCallbackId: "filter" },
    ],
    [
      "view_closed",
      { view: { id: "V3", callback_id: "dismiss", private_metadata: hidden }, is_cleared: false },
      { viewId: "V3", viewCallbackId: "dismiss", cleared: false },
    ],
  ];
  for (const [index, [type, extra, expected]] of samples.entries()) {
    const result = await post(type, extra);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(await result.text(), "");
    await until(() => received.events.length === index + 1, type);
    const event = received.events[index]!;
    assert.equal(event.type, type);
    assert.equal(event.account, "T2");
    assert.deepEqual(event.payload, {
      interactionType: type,
      userId: "U2",
      workspaceId: "T2",
      appId: "A2",
      ...expected,
    });
  }
  await h.assertSafe([SECRET, hidden], [JSON.stringify(received.events)]);
});

test("Slack replies to signed menu queries and invalid modals synchronously and publishes only an accepted submission across replicas", {
  timeout: 20000,
}, async (t) => {
  const { h, other } = await fixture(t);
  const entry = templates.find((t) => t.id === "slack-interactive-reports");
  assert.ok(entry?.definition.webhook);
  const webhook = structuredClone(entry.definition.webhook);
  const v = webhook.verification;
  assert.ok(v.kind === "hmac" && v.form?.blockKit);
  const cfg = v.form.blockKit;
  const menu = cfg.menus[0]!,
    view = cfg.views[0]!,
    title = view.fields[0]!,
    choice = view.fields[1]!;
  assert.ok(title.kind === "text" && choice.kind === "choice");
  const appId = cfg.appId,
    team = cfg.teamIds[0];
  for (const weakened of [
    { ...v, parts: [{ rawBody: true }] },
    { ...v, timestamp: { header: "x-slack-request-timestamp", toleranceSeconds: 601 } },
    { ...v, form: { ...v.form, jsonParameter: "other" } },
  ]) {
    const rejected = await h.request("/v1/admin/definitions", {
      method: "POST",
      json: h.definition("unsigned", {
        webhook: { ...webhook, verification: weakened } as Webhook,
        secrets: { signingSecret: SECRET },
      }),
    });
    assert.equal(rejected.status, 400);
  }
  const bypass = await h.request("/v1/admin/definitions", {
    method: "POST",
    json: h.definition("unsigned", {
      webhook: {
        ...webhook,
        handshake: { kind: "query-echo", parameter: "challenge", response: "text" },
      },
      secrets: { signingSecret: SECRET },
    }),
  });
  assert.equal(bypass.status, 400);
  await h.create(h.definition("slack-report", { webhook, secrets: { signingSecret: SECRET } }));
  const received = await stream(t, h, other.origin, "slack-report");
  const sensitive = "synthetic-never-broadcast-modal-text";
  const submit = (fields: Record<string, unknown>, forged = false, stale = false) => {
    const payload = {
      api_app_id: appId,
      team: { id: team },
      user: { id: "U1" },
      response_url: sensitive,
      bot_access_token: sensitive,
      ...fields,
    };
    const body = Buffer.from(new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
    const stamp = String(Math.floor(Date.now() / 1000) - (stale ? 1000 : 0));
    return h.request("/v1/events/ingest/slack-report", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...signed("slack", forged ? Buffer.from("different") : body, stamp),
      },
      body,
    });
  };
  const suggestion = {
    type: "block_suggestion",
    action_id: menu.actionId,
    value: menu.options[0]!.label.toUpperCase(),
  };
  assert.equal((await submit(suggestion, true)).status, 401);
  assert.equal((await submit(suggestion, false, true)).status, 401);
  assert.equal((await submit({ ...suggestion, team: { id: "TOTHER" } })).status, 403);
  const options = await submit(suggestion);
  assert.equal(options.status, 200);
  assert.match(options.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(await options.json(), {
    options: [
      { text: { type: "plain_text", text: menu.options[0]!.label }, value: menu.options[0]!.value },
    ],
  });
  const modal = (value: string) => ({
    type: "view_submission",
    view: {
      id: "V1",
      callback_id: view.callbackId,
      private_metadata: sensitive,
      state: {
        values: {
          [title.blockId]: { [title.actionId]: { type: "plain_text_input", value } },
          [choice.blockId]: {
            [choice.actionId]: {
              type: "static_select",
              selected_option: { value: choice.values[0] },
            },
          },
        },
      },
    },
  });
  const invalid = await submit(modal(""));
  assert.deepEqual(await invalid.json(), {
    response_action: "errors",
    errors: { [title.blockId]: title.error },
  });
  const good = await submit(modal(sensitive));
  assert.equal(good.status, 200);
  assert.equal(await good.text(), "");
  await until(() => received.events.length > 0, "accepted modal arrives at second replica");
  assert.deepEqual(
    received.events.map((e) => e.type),
    ["view_submission"],
  );
  assert.equal(received.events[0]!.account, team);
  assert.equal((received.events[0]!.payload as { viewId: string }).viewId, "V1");
  await h.assertSafe([SECRET, sensitive], [JSON.stringify(received.events)]);
});
