import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import net, { connect, createServer, type NetConnectOpts, type Socket } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify from "fastify";
import { templates } from "../src/catalog/index.ts";
import { createEvents } from "../src/events/index.ts";
import { eventChannel, RedisEventBus } from "../src/events/redis.ts";
import { EventService, STREAM_BUFFER, type StreamSink } from "../src/events/service.ts";
import { healthRoutes } from "../src/http/routes/health.ts";
import { addSite, listSites } from "../src/identity/directory.ts";
import type { Principal, SignInSession } from "../src/identity/types.ts";
import type { Db } from "../src/persistence/database.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { type ConnectionsHarness, connectionsHarness } from "./support/connections.ts";
import { freshDatabase, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  type IdentityHarness,
  identityHarness,
  operatorSignIn,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn, type TableauUser } from "./support/tableau.ts";

const SECRET = "events-signing-secret";
const alice: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-a",
  userName: "alice@example.com",
};
const carol: TableauUser = {
  siteId: "site-b",
  siteContentUrl: "beta",
  userId: "user-c",
  userName: "carol@example.com",
};
const operatorUser: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-op",
  userName: "op@example.com",
};

class Sink implements StreamSink {
  chunks: string[] = [];
  full = false;
  ended = false;
  #drain: (() => void) | undefined;
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.full;
  }
  onDrain(listener: () => void): void {
    this.#drain = listener;
  }
  drain(): void {
    this.full = false;
    this.#drain?.();
  }
  end(): void {
    this.ended = true;
  }
  frames(): { event: string; data: Record<string, unknown> }[] {
    return this.chunks
      .filter((c) => c.includes("event: "))
      .map((c) => ({
        event: /event: (.*)\n/.exec(c)?.[1] as string,
        data: JSON.parse(/data: (.*)\n/.exec(c)?.[1] as string),
      }));
  }
}

function signedDelivery(payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return {
    headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
    body: Buffer.from(body),
  };
}

const message = (id: string) => ({
  type: "event_callback",
  team_id: "T1",
  event_id: id,
  event: { type: "message" },
});

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

/** Forward to the private Redis while allowing its replies to disappear on a live socket. */
async function redisReplyGate() {
  const target = new URL(process.env.TDAS_TEST_REDIS as string);
  const sockets = new Set<Socket>();
  const held: { socket: Socket; chunk: Buffer }[] = [];
  let blocked: Socket | undefined;
  const gate = {
    withhold: false,
    dropped: 0,
    accepted: 0,
    requests: 0,
    withholdNewReplies: false,
    withholdFirstSubscription: false,
    withholdConnections: new Set<number>(),
    get connections() {
      return sockets.size;
    },
    url: "",
    release() {
      gate.withhold = false;
      for (const { socket, chunk } of held.splice(0)) socket.write(chunk);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
  const server = createServer((socket) => {
    const number = ++gate.accepted;
    const upstream = connect(Number(target.port), target.hostname);
    for (const connection of [socket, upstream]) {
      sockets.add(connection);
      connection.on("error", () => socket.destroy());
      connection.on("close", () => {
        sockets.delete(connection);
        socket.destroy();
        upstream.destroy();
      });
    }
    // Only the connection sending the first request after arming loses replies.
    // Replacement connections keep receiving Redis responses.
    const subscriptionCommand = "\r\nsubscribe\r\n";
    let commandTail = "";
    socket.on("data", (chunk: Buffer) => {
      gate.requests++;
      const commands = commandTail + chunk.toString();
      commandTail = commands.slice(1 - subscriptionCommand.length);
      if (gate.withholdFirstSubscription && commands.includes(subscriptionCommand)) {
        gate.withholdFirstSubscription = false;
        gate.withhold = true;
      }
      if (gate.withhold && !blocked) blocked = socket;
    });
    socket.pipe(upstream);
    upstream.on("data", (chunk: Buffer) => {
      if (
        (gate.withhold && socket === blocked) ||
        gate.withholdNewReplies ||
        gate.withholdConnections.has(number)
      ) {
        gate.dropped++;
        held.push({ socket, chunk });
      } else socket.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  gate.url = `redis://127.0.0.1:${(server.address() as { port: number }).port}`;
  return gate;
}

describe("events", () => {
  let tableau: TableauStandIn;
  let db: Db;
  let closeDb: (() => Promise<void>) | undefined;
  let h: IdentityHarness;
  let c: ConnectionsHarness;
  let a: Principal;
  let carolPrincipal: Principal;
  const services: EventService[] = [];

  const replica = async (
    url = process.env.TDAS_TEST_REDIS as string,
    publicOrigin = "https://service.test",
  ) => {
    const lines: string[] = [];
    const service = new EventService({
      bus: new RedisEventBus({
        publicOrigin,
        url,
        log: new Log((l) => lines.push(l)),
      }),
      connections: c.connections,
      clock: h.clock,
      log: new Log((l) => lines.push(l)),
      sessionUntil: async (principal) => principal.expiresAt,
    });
    await service.start();
    services.push(service);
    return { service, lines };
  };

  before(async () => {
    tableau = await new TableauStandIn().start();
  });
  after(async () => {
    for (const s of services.splice(0)) await s.close();
    await h.close();
    await closeDb?.();
    await tableau.close();
  });
  beforeEach(async () => {
    for (const s of services.splice(0)) await s.close();
    if (closeDb) {
      await h.close();
      await closeDb();
    }
    ({ db, close: closeDb } = await freshDatabase());
    h = await identityHarness(db, tableau);
    c = connectionsHarness(db, {
      keys: testKeys(),
      outbound: h.outbound,
      clock: h.clock,
    });
    const op = await tableauSignIn(h, tableau, operatorUser);
    const opSession = (await h.identity.readSignInSession(op.cookie)) as SignInSession;
    const opPrincipal = (await operatorSignIn(h, op.cookie)).principal;
    const alpha = ((await listSites(db))[0] as { id: string }).id;
    await addSite(db, "test", { deploymentId: DEPLOYMENT, contentUrl: "beta" });
    for (const [id, ownership] of [
      ["slack-bot", "shared"],
      ["slack-user", "personal"],
    ] as const) {
      await c.definitions.create("test", {
        id,
        displayName: id,
        apiHosts: ["https://slack.com/api", "https://files.slack.com"],
        authentication: { method: "static" },
        webhook: templates[0]?.definition.webhook,
        secrets: { signingSecret: SECRET },
        ownership,
        audience: [alpha],
      });
    }
    a = (await appSignIn(h, (await tableauSignIn(h, tableau, alice)).cookie)).principal;
    carolPrincipal = (await appSignIn(h, (await tableauSignIn(h, tableau, carol)).cookie))
      .principal;
  });

  test("Basic inbound secret stays sealed and absent from discovery, logs and cross-replica event payloads", async () => {
    const template = JSON.parse(
      readFileSync(
        new URL("../src/catalog/templates/azure-devops-events.json", import.meta.url),
        "utf8",
      ),
    );
    const inboundPassword = "synthetic-basic-inbound-only-password";
    const authorization = `Basic ${Buffer.from(`tdas-hooks:${inboundPassword}`).toString("base64")}`;
    const alpha = (await listSites(db))[0]!.id;
    const config = structuredClone(template.definition);
    config.webhook.event.account = [{ literal: "business/project-id" }];
    const created = await c.definitions.create("test", {
      ...config,
      id: "devops-hooks",
      audience: [alpha],
      secrets: { signingSecret: inboundPassword },
    });
    const publicView = await c.connections.listForApp(a);
    const stored = await db
      .selectFrom("definition_secrets")
      .selectAll()
      .where("definition_id", "=", "devops-hooks")
      .executeTakeFirstOrThrow();
    for (const value of [created, publicView, stored]) {
      assert.ok(!JSON.stringify(value).includes(inboundPassword));
      assert.ok(!JSON.stringify(value).includes(authorization));
    }
    const receiving = await replica();
    const other = await replica();
    await until(() => receiving.service.ready && other.service.ready, "redis");
    const sink = new Sink();
    await other.service.open(a, ["devops-hooks"], sink);
    const body = Buffer.from(
      JSON.stringify({
        eventType: "build.complete",
        resource: { id: 123, status: "completed", password: "not-projected" },
      }),
    );
    await (
      await receiving.service.ingest("devops-hooks", {
        headers: { authorization },
        rawHeaders: ["Authorization", authorization],
        body,
      })
    ).publish();
    await until(() => sink.frames().some((f) => f.event === "event"), "Basic event");
    const emitted = JSON.stringify(sink.frames());
    assert.ok(emitted.includes("build.complete"));
    for (const value of [inboundPassword, authorization, "not-projected"])
      assert.ok(!emitted.includes(value));
    await assert.rejects(() =>
      receiving.service.ingest("devops-hooks", {
        headers: { authorization },
        rawHeaders: ["Authorization", authorization, "authorization", authorization],
        body,
      }),
    );
    const lines = [...c.lines, ...receiving.lines, ...other.lines].join("\n");
    assert.ok(!lines.includes(inboundPassword));
    assert.ok(!lines.includes(authorization));
  });

  test("event channel metadata uses canonical installation origin and exact namespace", () => {
    assert.equal(eventChannel("https://service.test"), eventChannel("https://SERVICE.test:443/"));
    assert.notEqual(eventChannel("https://service.test"), eventChannel("https://other.test"));
    assert.match(
      eventChannel("https://service.test"),
      /^tableau-data-app-service:events:v1:[0-9a-f]{64}$/,
    );
  });

  test("V24 with events off no Redis module is loaded and no client is created", async () => {
    const script = `
      import { registerHooks } from "node:module";
      const seen = [];
      registerHooks({ resolve(specifier, context, next) { if (specifier === "redis" || specifier.endsWith("/redis.ts")) seen.push(specifier); return next(specifier, context); } });
      const { createEvents } = await import(${JSON.stringify(new URL("../src/events/index.ts", import.meta.url).href)});
      const off = await createEvents({ publicOrigin: "https://service.test", redisUrl: process.argv[1] || undefined, connections: {}, clock: { now: () => new Date() }, log: { child() { return this; } }, sessionUntil: async (principal) => principal.expiresAt });
      process.stdout.write(JSON.stringify({ created: off !== undefined, seen }));
    `;
    const run = (url: string) =>
      JSON.parse(
        execFileSync(process.execPath, ["--input-type=module", "-e", script, url], {
          encoding: "utf8",
        }),
      );
    assert.deepEqual(run(""), { created: false, seen: [] });
    const on = run("redis://127.0.0.1:1");
    assert.equal(on.created, true);
    assert.ok(on.seen.length > 0);
    assert.equal(
      await createEvents({
        publicOrigin: "https://service.test",
        redisUrl: undefined,
        connections: c.connections,
        clock: h.clock,
        log: new Log(() => {}),
        sessionUntil: async (principal) => principal.expiresAt,
      }),
      undefined,
    );
  });

  test("event IDs retain JSON identity without adding SSE framing lines", async () => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    for (const id of ["plain-id", "line\nbreak", "carriage\rreturn", "null\0byte"]) {
      const delivery = await r.service.ingest("slack-bot", signedDelivery(message(id)));
      await delivery.publish();
      await until(() => sink.frames().some((frame) => frame.data.id === id), "delivery");
      const chunk = sink.chunks.find((chunk) => chunk.includes(JSON.stringify(id)));
      assert.ok(chunk);
      assert.equal(chunk.split("\n\n").filter(Boolean).length, 1);
      assert.equal(chunk.startsWith("id: "), id === "plain-id");
      assert.equal(sink.frames().filter((frame) => frame.data.id === id).length, 1);
    }
  });

  test("an event fans out across replicas to every subscribed stream whose site is in the audience", async () => {
    const receiving = await replica();
    const other = await replica();
    await until(() => receiving.service.ready && other.service.ready, "redis");
    const aliceBot = new Sink();
    const aliceUser = new Sink();
    await other.service.open(a, ["slack-bot"], aliceBot);
    await other.service.open(a, ["slack-user"], aliceUser);
    assert.equal(
      await code(other.service.open(carolPrincipal, ["slack-bot"], new Sink())),
      "not-in-audience",
    );
    assert.equal(
      await code(other.service.open(a, ["missing"], new Sink())),
      "definition-not-found",
    );
    assert.deepEqual(aliceBot.frames(), [
      { event: "possible-loss", data: { reason: "stream-start" } },
    ]);

    for (const id of ["slack-bot", "slack-user"]) {
      const ingest = await receiving.service.ingest(id, signedDelivery(message(`Ev-${id}`)));
      assert.equal(ingest.response.status, 200);
      await ingest.publish();
    }
    await until(
      () => aliceBot.frames().length === 2 && aliceUser.frames().length === 2,
      "delivery",
    );
    const delivered = aliceBot.frames()[1]?.data as Record<string, unknown>;
    assert.equal(delivered.id, "Ev-slack-bot");
    assert.equal(delivered.definitionId, "slack-bot");
    assert.equal(delivered.type, "message");
    assert.equal(delivered.account, "T1");
    assert.equal(
      (aliceUser.frames()[1]?.data as Record<string, unknown>).definitionId,
      "slack-user",
    );

    // Narrowing the audience stops delivery to streams already open.
    const beta = (await listSites(db)).find((s) => s.contentUrl === "beta")?.id as string;
    await c.definitions.patch("test", "slack-bot", {
      audience: [beta],
      expectedVersion: (await c.definitions.viewForOperators("slack-bot")).version,
    });
    await (
      await receiving.service.ingest("slack-bot", signedDelivery(message("Ev-after")))
    ).publish();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(aliceBot.frames().length, 2);
  });

  test("stalled publication and replacement handshake recover without replay or idle client churn", async (t) => {
    const gate = await redisReplyGate();
    const r = await replica(gate.url);
    t.after(async () => {
      gate.release();
      await r.service.close();
      await gate.close();
    });
    await until(() => r.service.ready, "redis");
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    const delivery = await r.service.ingest("slack-bot", signedDelivery(message("stalled")));
    assert.equal(delivery.response.status, 200);
    gate.withholdConnections.add(3);
    gate.withhold = true;
    let published = false;
    const publishing = delivery.publish().then(() => {
      published = true;
    });
    await until(() => gate.dropped > 0, "withheld Redis reply");
    await until(() => published, "stalled publication to finish", 7_000);
    await publishing;
    assert.ok(r.lines.some((line) => line.includes("event not published")));
    assert.ok(sink.frames().some((f) => f.data.reason === "fan-out-unavailable"));
    await until(() => r.service.ready, "publisher recovery after stalled handshake", 10_000);
    assert.equal(gate.withhold, true);
    assert.equal(gate.accepted, 4);
    await until(() => gate.connections === 4, "only healthy publisher and subscriber sockets");
    await (await r.service.ingest("slack-bot", signedDelivery(message("after-stall")))).publish();
    await until(() => sink.frames().some((f) => f.data.id === "after-stall"), "later delivery");
    assert.equal(sink.frames().filter((f) => f.data.id === "stalled").length, 1);
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    assert.equal(r.service.ready, true);
    assert.equal(gate.accepted, 4);
    assert.equal(gate.connections, 4);
    await (await r.service.ingest("slack-bot", signedDelivery(message("after-idle")))).publish();
    await until(
      () => sink.frames().some((f) => f.data.id === "after-idle"),
      "idle client delivery",
    );
    assert.equal(sink.frames().filter((f) => f.data.id === "stalled").length, 1);
    await r.service.close();
  });

  test("initial publisher and subscriber handshakes recover when one startup reply stalls", async (t) => {
    await Promise.all(
      [1, 2].map(async (held) => {
        const gate = await redisReplyGate();
        gate.withholdConnections.add(held);
        const r = await replica(gate.url);
        t.after(async () => {
          gate.release();
          await r.service.close();
          await gate.close();
        });
        await until(() => r.service.ready, `initial client ${held} handshake recovery`, 8_000);
        assert.equal(gate.accepted, 3);
        await until(() => gate.connections === 4, "two healthy initial clients");
        const sink = new Sink();
        await r.service.open(a, ["slack-bot"], sink);
        const id = `startup-${held}`;
        await (await r.service.ingest("slack-bot", signedDelivery(message(id)))).publish();
        await until(() => sink.frames().some((f) => f.data.id === id), "startup recovery delivery");
        assert.equal(sink.frames().filter((f) => f.data.id === id).length, 1);
        await r.service.close();
        await until(() => gate.connections === 0, "startup clients closed");
      }),
    );
  });

  test("an unanswered first subscription recovers without duplicate delivery or idle reconnects", async (t) => {
    const gate = await redisReplyGate();
    gate.withholdFirstSubscription = true;
    const r = await replica(gate.url);
    const other = await replica();
    t.after(async () => {
      gate.release();
      await r.service.close();
      await gate.close();
    });
    await until(() => gate.dropped > 0 && other.service.ready, "unanswered subscription");
    assert.equal(r.service.ready, false);
    const health = Fastify();
    t.after(() => health.close());
    healthRoutes(health, { db, events: r.service });
    assert.equal((await health.inject("/health/ready")).statusCode, 503);
    assert.equal((await health.inject("/health/live")).statusCode, 200);
    const sink = new Sink();
    const healthySink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    await other.service.open(a, ["slack-bot"], healthySink);
    await (
      await other.service.ingest("slack-bot", signedDelivery(message("during-stall")))
    ).publish();
    await until(
      () => healthySink.frames().some((f) => f.data.id === "during-stall"),
      "healthy delivery",
    );
    assert.ok(!sink.frames().some((f) => f.data.id === "during-stall"));

    await until(() => r.service.ready, "first subscription recovery", 8_000);
    assert.equal((await health.inject("/health/ready")).statusCode, 200);
    assert.equal(gate.accepted, 3);
    await until(() => gate.connections === 4, "two healthy clients after subscription recovery");
    assert.ok(sink.frames().some((f) => f.data.reason === "fan-out-reconnected"));
    gate.release();
    await (
      await other.service.ingest("slack-bot", signedDelivery(message("after-subscription")))
    ).publish();
    await until(
      () => sink.frames().some((f) => f.data.id === "after-subscription"),
      "recovered delivery",
    );
    assert.equal(sink.frames().filter((f) => f.data.id === "after-subscription").length, 1);
    assert.ok(!sink.frames().some((f) => f.data.id === "during-stall"));
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    assert.equal(r.service.ready, true);
    assert.equal(gate.accepted, 3);
    assert.equal(gate.connections, 4);
    await (
      await other.service.ingest("slack-bot", signedDelivery(message("after-subscription-idle")))
    ).publish();
    await until(
      () => sink.frames().some((f) => f.data.id === "after-subscription-idle"),
      "idle delivery",
    );
    assert.equal(sink.frames().filter((f) => f.data.id === "after-subscription-idle").length, 1);
  });

  test("shutdown discards an unanswered first subscription without reconnecting", async (t) => {
    const gate = await redisReplyGate();
    gate.withholdFirstSubscription = true;
    const r = await replica(gate.url);
    t.after(async () => {
      gate.release();
      await r.service.close();
      await gate.close();
    });
    await until(() => gate.dropped > 0, "unanswered subscription before shutdown");
    await r.service.close();
    await until(() => gate.connections === 0, "closed subscription clients");
    const accepted = gate.accepted;
    await new Promise((resolve) => setTimeout(resolve, 6_500));
    assert.equal(r.service.ready, false);
    assert.equal(gate.connections, 0);
    assert.equal(gate.accepted, accepted);
    assert.ok(!r.lines.some((line) => line.includes("redis subscription timed out")));
  });

  test("shutdown discards an unanswered Redis publication and finishes closing streams", async (t) => {
    const gate = await redisReplyGate();
    const r = await replica(gate.url);
    t.after(async () => {
      gate.release();
      await r.service.close();
      await gate.close();
    });
    await until(() => r.service.ready, "redis");
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    gate.withhold = true;
    const delivery = await r.service.ingest("slack-bot", signedDelivery(message("shutdown")));
    let published = false;
    const publishing = delivery.publish().then(() => {
      published = true;
    });
    await until(() => gate.dropped > 0, "withheld Redis reply");
    let closed = false;
    const closing = r.service.close().then(() => {
      closed = true;
    });
    assert.equal(sink.ended, true);
    assert.deepEqual(sink.frames().at(-1), {
      event: "end",
      data: { reason: "service-stopping" },
    });
    await until(() => closed && published, "event service shutdown", 1_000);
    await Promise.all([closing, publishing]);
    assert.equal(r.service.ready, false);
    await until(() => gate.connections === 0, "closed Redis sockets");
    const accepted = gate.accepted;
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(gate.connections, 0);
    assert.equal(gate.accepted, accepted);
  });

  test("shutdown disposes a replacement publisher whose TCP connection completes after close", async (t) => {
    const gate = await redisReplyGate();
    const port = Number(new URL(gate.url).port);
    const createConnection = net.createConnection;
    let attempts = 0;
    let releaseConnect: (() => void) | undefined;
    t.mock.method(net, "createConnection", (options: NetConnectOpts) => {
      if (!("port" in options) || Number(options.port) !== port) return createConnection(options);
      attempts++;
      return createConnection({
        ...options,
        host: "delayed-redis.test",
        lookup: (_hostname, lookupOptions, callback) => {
          const release = () => {
            if (lookupOptions.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
            else callback(null, "127.0.0.1", 4);
          };
          if (attempts <= 2) release();
          else releaseConnect = release;
        },
      });
    });
    const r = await replica(gate.url);
    t.after(async () => {
      releaseConnect?.();
      gate.release();
      await r.service.close();
      await gate.close();
    });
    await until(() => r.service.ready, "redis");
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    gate.withhold = true;
    const delivery = await r.service.ingest("slack-bot", signedDelivery(message("late-connect")));
    await delivery.publish();
    await until(() => releaseConnect !== undefined, "replacement TCP lookup");
    assert.equal(attempts, 3);
    assert.equal(gate.accepted, 2);
    assert.ok(r.lines.some((line) => line.includes("redis publication timed out")));
    await r.service.close();
    assert.equal(sink.ended, true);
    assert.equal(r.service.ready, false);
    await until(() => gate.connections === 0, "original clients closed");
    const requests = gate.requests;
    // A ready-event guard alone would leak this socket because its handshake cannot finish.
    gate.withholdNewReplies = true;
    releaseConnect?.();
    releaseConnect = undefined;
    await until(() => gate.accepted === 3, "late TCP connection");
    await until(() => gate.connections === 0, "late Redis socket disposal", 1_000);
    assert.equal(gate.requests, requests);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(gate.connections, 0);
    assert.equal(attempts, 3);
    assert.equal(r.service.ready, false);
  });

  test("a rejected publication signals affected local streams while ready connections keep delivering", async (t) => {
    const { RedisClient } = await import("redis");
    const connect = RedisClient.prototype.connect;
    const clients: InstanceType<typeof RedisClient>[] = [];
    let rejectNext = false;
    t.mock.method(
      RedisClient.prototype,
      "connect",
      function (this: InstanceType<typeof RedisClient>) {
        clients.push(this);
        const client = this as unknown as import("redis").RedisClientType;
        const publish = client.publish.bind(client);
        t.mock.method(client, "publish", async (...args: Parameters<typeof publish>) => {
          if (rejectNext) {
            rejectNext = false;
            throw new Error("synthetic publication rejection");
          }
          return await publish(...args);
        });
        return connect.call(this);
      },
    );
    const r = await replica();
    const other = await replica();
    await until(() => r.service.ready && other.service.ready, "redis");
    const remote = new Sink();
    await other.service.open(a, ["slack-bot"], remote);
    const fast = new Sink();
    const slow = new Sink();
    const otherDefinition = new Sink();
    await r.service.open(a, ["slack-bot"], fast);
    await r.service.open(a, ["slack-bot"], slow);
    await r.service.open(a, ["slack-user"], otherDefinition);
    slow.full = true;
    await (await r.service.ingest("slack-bot", signedDelivery(message("before")))).publish();
    await until(() => slow.frames().some((f) => f.data.id === "before"), "initial delivery");
    const missed = await r.service.ingest("slack-bot", signedDelivery(message("missed")));
    assert.equal(missed.response.status, 200);
    rejectNext = true;
    await missed.publish();
    assert.equal(r.service.ready, true);
    assert.ok(clients.every((client) => client.isReady));
    assert.deepEqual(fast.frames().at(-1), {
      event: "possible-loss",
      data: { reason: "fan-out-unavailable" },
    });
    assert.deepEqual(otherDefinition.frames(), [
      { event: "possible-loss", data: { reason: "stream-start" } },
    ]);
    await (await r.service.ingest("slack-bot", signedDelivery(message("after")))).publish();
    await until(() => fast.frames().some((f) => f.data.id === "after"), "continued delivery");
    await until(
      () => remote.frames().some((f) => f.data.id === "after"),
      "remote continued delivery",
    );
    slow.drain();
    for (const sink of [fast, slow]) {
      assert.ok(!sink.frames().some((f) => f.data.id === "missed"));
      assert.deepEqual(
        sink
          .frames()
          .slice(-2)
          .map((f) => [f.event, f.data.reason ?? f.data.id]),
        [
          ["possible-loss", "fan-out-unavailable"],
          ["event", "after"],
        ],
      );
    }
    await until(
      () => remote.frames().some((f) => f.data.reason === "fan-out-unavailable"),
      "remote rejection loss",
    );
    assert.deepEqual(
      remote
        .frames()
        .filter((f) => f.event === "event")
        .map((f) => f.data.id),
      ["before", "after"],
    );
    assert.equal(remote.frames().filter((f) => f.data.reason === "fan-out-unavailable").length, 1);
  });

  test("publisher recovery notifies healthy replicas without replaying events or changing legacy delivery", async (t) => {
    const { createClient, RedisClient } = await import("redis");
    const connect = RedisClient.prototype.connect;
    const clients: InstanceType<typeof RedisClient>[] = [];
    t.mock.method(
      RedisClient.prototype,
      "connect",
      function (this: InstanceType<typeof RedisClient>) {
        clients.push(this);
        return connect.call(this);
      },
    );
    const receiving = await replica();
    const publisher = clients[0]! as unknown as import("redis").RedisClientType;
    const other = await replica();
    const isolated = await replica(undefined, "https://isolated.test");
    await until(
      () => receiving.service.ready && other.service.ready && isolated.service.ready,
      "replicas",
    );
    const healthy = new Sink();
    const isolatedSink = new Sink();
    await other.service.open(a, ["slack-bot"], healthy);
    await isolated.service.open(a, ["slack-bot"], isolatedSink);

    // The old Redis adapter parsed every message as a ServiceEvent and handed it to this predicate.
    const legacySubscriber = createClient({ url: process.env.TDAS_TEST_REDIS as string });
    await legacySubscriber.connect();
    const legacy = new EventService({
      bus: {
        ready: true,
        start: async (handlers) => {
          await legacySubscriber.subscribe(eventChannel("https://service.test"), (message) => {
            handlers.onEvent(JSON.parse(message));
          });
        },
        publish: async () => {},
        close: async () => {
          await legacySubscriber.close();
        },
      },
      connections: c.connections,
      clock: h.clock,
      log: new Log(() => {}),
      sessionUntil: async (principal) => principal.expiresAt,
    });
    await legacy.start();
    services.push(legacy);
    const legacySink = new Sink();
    await legacy.open(a, ["slack-bot"], legacySink);
    await (
      await receiving.service.ingest("slack-bot", signedDelivery(message("before")))
    ).publish();
    await until(
      () =>
        healthy.frames().some((f) => f.data.id === "before") &&
        legacySink.frames().some((f) => f.data.id === "before"),
      "initial delivery",
    );

    publisher.destroy();
    assert.equal(receiving.service.ready, false);
    assert.equal(other.service.ready, true);
    for (let i = 0; i < 3; i++) {
      const missed = await receiving.service.ingest(
        "slack-bot",
        signedDelivery(message(`missed-${i}`)),
      );
      assert.equal(missed.response.status, 200);
      await missed.publish();
    }
    const publish = publisher.publish.bind(publisher);
    let rejections = 2;
    let noticeAttempts = 0;
    t.mock.method(publisher, "publish", async (...args: Parameters<typeof publish>) => {
      const body = JSON.parse(args[1] as string) as { definitionId?: string };
      if (!body.definitionId) {
        noticeAttempts++;
        if (rejections-- > 0) throw new Error("synthetic recovery notice rejection");
      }
      return await publish(...args);
    });
    await publisher.connect();
    await until(
      () => receiving.lines.some((line) => line.includes("redis loss notice failed")),
      "rejected recovery notice",
    );
    const beforeBusiness = noticeAttempts;
    const resumed = await receiving.service.ingest("slack-bot", signedDelivery(message("resumed")));
    assert.equal(resumed.response.status, 200);
    await resumed.publish();
    await until(
      () => healthy.frames().some((f) => f.data.id === "resumed"),
      "business delivery despite rejected notice",
    );
    assert.equal(noticeAttempts, beforeBusiness);
    await until(
      () => healthy.frames().some((f) => f.data.reason === "fan-out-unavailable"),
      "remote loss retry",
    );
    await (await receiving.service.ingest("slack-bot", signedDelivery(message("after")))).publish();
    await until(
      () =>
        healthy.frames().some((f) => f.data.id === "after") &&
        legacySink.frames().some((f) => f.data.id === "after"),
      "recovered delivery",
    );
    assert.equal(other.service.ready, true);
    assert.deepEqual(
      healthy.frames().map((f) => [f.event, f.data.reason ?? f.data.id]),
      [
        ["possible-loss", "stream-start"],
        ["event", "before"],
        ["event", "resumed"],
        ["possible-loss", "fan-out-unavailable"],
        ["event", "after"],
      ],
    );
    assert.deepEqual(
      legacySink.frames().map((f) => [f.event, f.data.reason ?? f.data.id]),
      [
        ["possible-loss", "stream-start"],
        ["event", "before"],
        ["event", "resumed"],
        ["event", "after"],
      ],
    );
    assert.deepEqual(isolatedSink.frames(), [
      { event: "possible-loss", data: { reason: "stream-start" } },
    ]);

    let attemptsBeforeClose = 0;
    t.mock.method(publisher, "publish", async () => {
      attemptsBeforeClose++;
      throw new Error("synthetic persistent publication rejection");
    });
    await (
      await receiving.service.ingest("slack-bot", signedDelivery(message("shutdown-miss")))
    ).publish();
    await until(() => attemptsBeforeClose === 2, "notice rejected before shutdown");
    await receiving.service.close();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(attemptsBeforeClose, 2);
  });

  test("a failed event authority lookup reports loss to affected subscribers before delivery recovers", async (t) => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const fast = new Sink();
    const slow = new Sink();
    const otherDefinition = new Sink();
    await r.service.open(a, ["slack-bot"], fast);
    await r.service.open(a, ["slack-bot"], slow);
    await r.service.open(a, ["slack-user"], otherDefinition);
    // Leave the slow stream blocked on an ordinary frame before the failed lookup.
    slow.full = true;
    await (await r.service.ingest("slack-bot", signedDelivery(message("before")))).publish();
    await until(() => slow.frames().some((f) => f.data.id === "before"), "initial delivery");
    const missed = await r.service.ingest("slack-bot", signedDelivery(message("missed")));
    const get = c.definitions.get.bind(c.definitions);
    let failed = false;
    t.mock.method(c.definitions, "get", async (id: string) => {
      if (!failed) {
        failed = true;
        throw new Error("synthetic transient definition read failure");
      }
      return get(id);
    });
    await missed.publish();
    await until(
      () => r.lines.some((line) => line.includes("event not delivered")),
      "failed lookup",
    );
    assert.equal(fast.frames().at(-1)?.event, "possible-loss");
    assert.equal(fast.frames().at(-1)?.data.reason, "fan-out-unavailable");
    assert.deepEqual(otherDefinition.frames(), [
      { event: "possible-loss", data: { reason: "stream-start" } },
    ]);
    await (await r.service.ingest("slack-bot", signedDelivery(message("recovered")))).publish();
    await until(() => fast.frames().some((f) => f.data.id === "recovered"), "recovered delivery");
    assert.ok(!fast.frames().some((f) => f.data.id === "missed"));
    assert.ok(!slow.frames().some((f) => f.data.id === "recovered"));
    slow.drain();
    assert.deepEqual(
      slow
        .frames()
        .slice(-2)
        .map((f) => [f.event, f.data.reason ?? f.data.id]),
      [
        ["possible-loss", "fan-out-unavailable"],
        ["event", "recovered"],
      ],
    );
    assert.equal(r.service.streamCount, 3);
  });

  test("V25 forged or stale deliveries are refused before fan-out, and URL verification is answered", async () => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const forged = signedDelivery(message("Ev-x"));
    forged.headers["x-slack-signature"] = `v0=${"0".repeat(64)}`;
    assert.equal(await code(r.service.ingest("slack-bot", forged)), "event-signature-invalid");
    const challenge = await r.service.ingest(
      "slack-bot",
      signedDelivery({ type: "url_verification", challenge: "c-1" }),
    );
    assert.deepEqual(challenge.response, {
      status: 200,
      contentType: "text/plain; charset=utf-8",
      body: "c-1",
    });
  });

  test("one shared event frame serves fast and buffered subscribers without repeated serialization", async (t) => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const sinks = Array.from({ length: 12 }, () => new Sink());
    for (const [i, sink] of sinks.entries()) {
      sink.full = i >= 6;
      await r.service.open(a, ["slack-bot"], sink);
    }
    const expired = new Sink();
    await r.service.open(
      { ...a, expiresAt: new Date(h.clock.now().getTime() + 60_000) },
      ["slack-bot"],
      expired,
    );
    h.clock.offsetMs += 61_000;
    const stringify = JSON.stringify;
    let serialized = 0;
    t.mock.method(JSON, "stringify", (...args: Parameters<typeof JSON.stringify>) => {
      const value = args[0];
      if (
        value &&
        typeof value === "object" &&
        "definitionId" in value &&
        value.definitionId === "slack-bot" &&
        "id" in value &&
        typeof value.id === "string" &&
        value.id.startsWith("shared-")
      )
        serialized++;
      return stringify(...args);
    });
    for (let i = 0; i < 25; i++) {
      const event = {
        ...message(`shared-${i}`),
        event: { type: "message", text: "x".repeat(32768) },
      };
      await (await r.service.ingest("slack-bot", signedDelivery(event))).publish();
    }
    await until(
      () => sinks[0]!.frames().filter((f) => f.event === "event").length === 25,
      "shared feed",
    );
    // Each event is encoded once for Redis and once for all local SSE subscribers.
    assert.equal(serialized, 50);
    const expected = sinks[0]!.frames().filter((f) => f.event === "event");
    for (const [i, sink] of sinks.entries()) {
      if (i >= 6) {
        assert.equal(sink.frames().filter((f) => f.event === "event").length, 0);
        sink.drain();
      }
      assert.deepEqual(
        sink.frames().filter((f) => f.event === "event"),
        expected,
      );
    }
    assert.ok(expired.ended);
    assert.deepEqual(
      expired.frames().map((f) => [f.event, f.data.reason]),
      [
        ["possible-loss", "stream-start"],
        ["end", "session-expired"],
      ],
    );
    assert.equal(r.service.streamCount, 12);
  });

  test("a slow client's buffer is bounded and it is told about loss", async () => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);
    sink.full = true;
    sink.write(": block\n\n");
    for (let i = 0; i < STREAM_BUFFER + 10; i++)
      await (await r.service.ingest("slack-bot", signedDelivery(message(`Ev${i}`)))).publish();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = sink.frames().length;
    sink.drain();
    const after = sink.frames().slice(before);
    assert.deepEqual(after[0], { event: "possible-loss", data: { reason: "slow-client" } });
    const ids = after.slice(1).map((f) => f.data.id);
    assert.equal(ids.length, STREAM_BUFFER);
    assert.equal(ids[0], "Ev10");
  });

  test("a transient first subscription failure recovers on the same ready connections", async (t) => {
    const { RedisClient } = await import("redis");
    const connect = RedisClient.prototype.connect;
    const clients: InstanceType<typeof RedisClient>[] = [];
    let attempts = 0;
    let rejectNext = true;
    // Reject one command without interrupting either real local Redis connection.
    t.mock.method(
      RedisClient.prototype,
      "connect",
      function (this: InstanceType<typeof RedisClient>) {
        clients.push(this);
        const subscribe = this.subscribe.bind(this);
        this.subscribe = async (...args) => {
          attempts++;
          if (rejectNext) {
            rejectNext = false;
            // Finish both initial ready callbacks before rejecting on healthy connections.
            await until(() => clients.every((client) => client.isReady), "both Redis clients");
            throw new Error("temporary subscription failure");
          }
          await subscribe(...args);
        };
        return connect.call(this);
      },
    );
    const r = await replica();
    await until(() => r.lines.some((line) => line.includes("redis subscribe failed")), "rejection");
    assert.equal(r.service.ready, false);
    assert.equal(clients.length, 2);
    assert.ok(clients.every((client) => client.isReady));
    const health = Fastify();
    t.after(() => health.close());
    healthRoutes(health, { db, events: r.service });
    assert.equal((await health.inject("/health/ready")).statusCode, 503);
    const sink = new Sink();
    await r.service.open(a, ["slack-bot"], sink);

    await until(() => r.service.ready, "subscription retry");
    assert.equal((await health.inject("/health/ready")).statusCode, 200);
    assert.equal(clients.length, 2);
    assert.equal(attempts, 2);
    assert.ok(sink.frames().some((frame) => frame.data.reason === "fan-out-reconnected"));
    await (await r.service.ingest("slack-bot", signedDelivery(message("Ev-retried")))).publish();
    await until(() => sink.frames().some((frame) => frame.data.id === "Ev-retried"), "delivery");
    assert.equal(sink.frames().filter((frame) => frame.data.id === "Ev-retried").length, 1);

    rejectNext = true;
    const stopping = await replica();
    await until(
      () => stopping.lines.some((line) => line.includes("redis subscribe failed")),
      "rejection before shutdown",
    );
    await stopping.service.close();
    const attemptsAtClose = attempts;
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(attempts, attemptsAtClose);
    assert.equal(stopping.service.ready, false);
  });

  test("V24 with Redis down only events stop, streams report loss, and fan-out resumes", async (t) => {
    const port = await freePort();
    let server: ChildProcess | undefined;
    const startRedis = async () => {
      server = spawn(
        process.env.TDAS_TEST_REDIS_BIN as string,
        ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
        { stdio: "ignore" },
      );
      await new Promise((r) => setTimeout(r, 300));
    };
    try {
      // Starting with Redis unreachable does not fail.
      const r = await replica(`redis://127.0.0.1:${port}`);
      assert.equal(r.service.ready, false);
      const health = Fastify();
      t.after(() => health.close());
      healthRoutes(health, { db, events: r.service });
      const origin = await health.listen({ port: 0, host: "127.0.0.1" });
      const readiness = async (expected: number) => {
        const response = await fetch(`${origin}/health/ready`);
        assert.equal(response.status, expected);
        assert.equal(await response.text(), "");
        const live = await fetch(`${origin}/health/live`);
        assert.equal(live.status, 200);
        assert.deepEqual(await live.json(), { status: "live" });
      };
      await readiness(503);
      const sink = new Sink();
      await r.service.open(a, ["slack-bot"], sink);
      assert.deepEqual(
        sink.frames().map((f) => f.data.reason),
        ["stream-start", "fan-out-unavailable"],
      );
      // Ingest still verifies and acknowledges during a known outage.
      const acked = await r.service.ingest("slack-bot", signedDelivery(message("Ev-down")));
      assert.equal(acked.response.status, 200);
      await acked.publish();
      assert.ok(r.lines.some((l) => l.includes("event not published")));
      for (let i = 0; i < 3; i++)
        await (
          await r.service.ingest("slack-bot", signedDelivery(message(`Ev-down-${i}`)))
        ).publish();
      assert.deepEqual(
        sink.frames().map((f) => f.data.reason),
        ["stream-start", "fan-out-unavailable"],
      );

      await startRedis();
      await until(() => r.service.ready, "redis up", 10_000);
      await readiness(200);
      await until(
        () => sink.frames().some((f) => f.data.reason === "fan-out-reconnected"),
        "reconnect loss",
      );
      await (await r.service.ingest("slack-bot", signedDelivery(message("Ev-up")))).publish();
      await until(
        () => sink.frames().some((f) => f.data.id === "Ev-up"),
        "delivery after reconnect",
      );

      server?.kill("SIGKILL");
      await until(() => !r.service.ready, "redis down", 10_000);
      await readiness(503);
      const unavailable = () =>
        sink.frames().filter((f) => f.data.reason === "fan-out-unavailable").length;
      await until(() => unavailable() === 2, "down loss");
      await startRedis();
      await until(() => r.service.ready, "established subscription reconnect", 10_000);
      await readiness(200);
      await until(
        () => sink.frames().filter((f) => f.data.reason === "fan-out-reconnected").length === 2,
        "second reconnect loss",
      );
      await (await r.service.ingest("slack-bot", signedDelivery(message("Ev-again")))).publish();
      await until(() => sink.frames().some((f) => f.data.id === "Ev-again"), "second recovery");
    } finally {
      server?.kill("SIGKILL");
    }
  });

  test("a stream still opening when shutdown begins is refused, not left open", async () => {
    const r = await replica();
    await until(() => r.service.ready, "redis");
    const current = c.definitions.current.bind(c.definitions);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let loading!: () => void;
    const loaded = new Promise<void>((resolve) => {
      loading = resolve;
    });
    c.definitions.current = async (...args: Parameters<typeof current>) => {
      loading();
      await gate;
      return await current(...args);
    };
    try {
      const opening = code(r.service.open(a, ["slack-bot"], new Sink()));
      await loaded;
      r.service.closeStreams();
      release();
      assert.equal(await opening, "service-stopping");
      assert.equal(r.service.streamCount, 0);
    } finally {
      c.definitions.current = current;
    }
  });

  test("streams close when the session ends", async () => {
    const lines: string[] = [];
    let valid = true;
    const service = new EventService({
      bus: new RedisEventBus({
        publicOrigin: "https://service.test",
        url: process.env.TDAS_TEST_REDIS as string,
        log: new Log((l) => lines.push(l)),
      }),
      connections: c.connections,
      clock: h.clock,
      log: new Log((l) => lines.push(l)),
      sessionUntil: async () => (valid ? new Date(h.clock.now().getTime() + 100) : undefined),
    });
    await service.start();
    services.push(service);
    await until(() => service.ready, "redis");
    const sink = new Sink();
    await service.open(a, ["slack-bot"], sink);
    valid = false;
    await until(() => sink.ended, "stream recheck");
    assert.equal(sink.ended, true);
    assert.equal(service.streamCount, 0);
    assert.ok(sink.frames().some((f) => f.event === "end" && f.data.reason === "session-ended"));
  });
});

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ServiceError, String(error));
    return error.code;
  }
  assert.fail("expected a ServiceError");
}

test("a paused stream withholds queued frames at the admission deadline and ends on failed refresh", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const definition = { enabled: true, retired: false, audience: ["site"], webhook: {} };
  let deliver!: (event: import("../src/events/types.ts").ServiceEvent) => void;
  const checked = Promise.withResolvers<Date | undefined>();
  let lookups = 0;
  const service = new EventService({
    bus: {
      ready: true,
      start: async (handlers) => {
        deliver = handlers.onEvent;
      },
      publish: async () => {},
      close: async () => {},
    },
    connections: {
      definitions: {
        current: async () => new Map([["messages", definition]]),
        get: async () => definition,
      },
    } as unknown as ConnectionsHarness["connections"],
    clock: { now: () => new Date() },
    log: new Log(() => {}),
    sessionUntil: async () => (++lookups === 1 ? new Date(1500) : checked.promise),
  });
  await service.start();
  t.after(() => service.close());
  const sink = new Sink();
  sink.full = true;
  await service.open(
    { kind: "app", trustedSiteId: "site", expiresAt: new Date(60_000) } as Principal,
    ["messages"],
    sink,
  );
  deliver({
    id: "queued",
    definitionId: "messages",
    type: "message",
    account: "account",
    payload: null,
    receivedAt: new Date().toISOString(),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(500);
  sink.drain();
  assert.equal(lookups, 2);
  assert.deepEqual(
    sink.frames().map((frame) => frame.event),
    ["possible-loss"],
  );
  checked.reject(new ServiceError(503, "admission-unavailable", "Unavailable"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sink.ended, true);
  assert.deepEqual(
    sink.frames().map((frame) => frame.event),
    ["possible-loss", "end"],
  );
});
