import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { Placement } from "../src/contracts/operator.ts";
import { Outbound } from "../src/platform/outbound.ts";
import { loopback, standIn, testCa } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";

test("native route delivers a classified timeout then closes an incomplete upload", async () => {
  let hits = 0;
  const provider = await standIn((request) => {
    hits++;
    request.on("data", () => {});
  });
  const outbound = new Outbound({
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    idleTimeoutMs: 50,
    extraCa: [testCa()],
    resolver: loopback,
  });
  const f = await intakeFixture();
  try {
    await f.c.definitions.create("test", {
      id: "upload",
      displayName: "Upload",
      ownership: "personal",
      audience: [f.siteId],
      authentication: { method: "static" },
      apiHosts: [provider.origin],
      privateHosts: true,
    });
    await f.c.connections.setPersonalCredential(f.app.principal, "upload", {
      kind: "token",
      value: "fixture-key",
    });
    const replica = await f.replica(outbound);
    const origin = new URL(replica.origin);
    const wire = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: Number(origin.port) });
      let response = "";
      socket.setEncoding("utf8");
      socket.setTimeout(1000, () =>
        socket.destroy(new Error("server left incomplete upload socket open")),
      );
      socket.on("error", reject);
      socket.on("data", (data) => {
        response += data;
      });
      socket.on("end", () => resolve(response));
      socket.on("connect", () =>
        socket.write(
          `POST /v1/native/upload/resource HTTP/1.1\r\nHost: ${origin.host}\r\nTableau-Service-Authorization: Bearer ${f.app.bearer}\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\npartial`,
        ),
      );
    });
    const [headers, body] = wire.split("\r\n\r\n");
    assert.match(headers!, /^HTTP\/1.1 504 /);
    assert.match(headers!, /\r\nconnection: close/i);
    assert.match(headers!, /\r\ntableau-service-error: 1/i);
    const error = JSON.parse(body!).error;
    assert.equal(error.code, "upstream-timeout");
    assert.equal(error.upstream, "may-have-been-sent");
    assert.equal(hits, 1);
  } finally {
    await f.close();
    await outbound.close();
    await provider.close();
  }
});

for (const placement of [
  { kind: "aws-sigv4", service: "athena", region: "us-east-1" },
  { kind: "aws-bedrock-model", region: "us-east-1", modelId: "anthropic.fixture:0" },
  { kind: "plaid-item", clientId: "fixture-client" },
] satisfies Placement[]) {
  test(`native ${placement.kind} preparation times out stalled input and permits healthy progress`, async (t) => {
    const outbound = new Outbound({
      connectTimeoutMs: 2000,
      headersTimeoutMs: 2000,
      idleTimeoutMs: 50,
    });
    let sent = 0;
    outbound.request = async () => {
      sent++;
      return { status: 200, headers: [], body: Readable.from(["{}"]) };
    };
    const f = await intakeFixture();
    try {
      const plaid = placement.kind === "plaid-item";
      await f.c.definitions.create("test", {
        id: "prepared",
        displayName: "Prepared",
        ownership: "personal",
        audience: [f.siteId],
        authentication: { method: "static" },
        credentialPlacement: placement,
        apiHosts: [
          plaid
            ? "https://sandbox.plaid.com"
            : placement.kind === "aws-sigv4"
              ? "https://athena.us-east-1.amazonaws.com"
              : "https://bedrock-runtime.us-east-1.amazonaws.com",
        ],
        ...(plaid ? { secrets: { clientSecret: "fixture-secret" } } : {}),
      });
      await f.c.connections.setPersonalCredential(
        f.app.principal,
        "prepared",
        plaid
          ? { kind: "token", value: "fixture-item" }
          : {
              kind: "aws",
              accessKeyId: "TESTCREDENTIAL000001",
              secretAccessKey: "SyntheticTestSecret0000000000000000000",
            },
      );
      const replica = await f.replica(outbound);
      const origin = new URL(replica.origin);
      const target = plaid
        ? "/accounts/get"
        : placement.kind === "aws-sigv4"
          ? "/"
          : "/model/anthropic.fixture%3A0/converse";
      const aws = placement.kind === "aws-sigv4";
      // Drive inactivity separately from wall time, acknowledging each byte at the real input.
      let elapsed = 0;
      t.mock.method(performance, "now", () => elapsed);
      t.mock.timers.enable({ apis: ["setInterval"] });
      const advance = (ms: number) => {
        elapsed += ms;
        t.mock.timers.tick(ms);
      };
      const watchUpload = outbound.watchUpload.bind(outbound);
      let receiveSource: ((source: Readable) => void) | undefined;
      t.mock.method(outbound, "watchUpload", (source: Readable, error?: Error) => {
        const upload = watchUpload(source, error);
        assert.ok(receiveSource);
        receiveSource(source);
        receiveSource = undefined;
        return upload;
      });
      const upload = async (progress: boolean) => {
        const monitored = new Promise<Readable>((resolve) => {
          receiveSource = resolve;
        });
        const socket = connect({ host: "127.0.0.1", port: Number(origin.port) });
        const payload = '{"options":{}}';
        const response = new Promise<string>((resolve, reject) => {
          let wire = "";
          socket.setEncoding("utf8");
          socket.setTimeout(1000, () =>
            socket.destroy(new Error("preparation left stalled upload open")),
          );
          socket.on("error", reject);
          socket.on("data", (chunk) => {
            wire += chunk;
          });
          socket.on("end", () => resolve(wire));
          socket.on("close", () => reject(new Error("upload socket closed before response end")));
          socket.on("connect", () => {
            socket.write(
              `POST /v1/native/prepared${target} HTTP/1.1\r\nHost: ${origin.host}\r\nTableau-Service-Authorization: Bearer ${f.app.bearer}\r\nContent-Type: ${aws ? "application/x-amz-json-1.1" : "application/json"}\r\n${aws ? "X-Amz-Target: AmazonAthena.GetQueryExecution\r\n" : ""}Content-Length: ${progress ? Buffer.byteLength(payload) : 100}\r\nConnection: close\r\n\r\n`,
            );
          });
        });
        try {
          const source = await Promise.race([monitored, response.then(() => undefined)]);
          if (source) {
            const write = async (chunk: string) => {
              const reading = new AbortController();
              try {
                const received = once(source, "data", { signal: reading.signal });
                socket.write(chunk);
                return await Promise.race([received.then(() => true), response.then(() => false)]);
              } finally {
                reading.abort();
              }
            };
            if (progress) {
              const started = elapsed;
              for (const chunk of payload) {
                advance(20);
                if (!(await write(chunk))) return await response;
              }
              assert.ok(elapsed - started > 50);
            } else {
              if (await write("{")) advance(60);
            }
          }
          return await response;
        } finally {
          socket.destroy();
        }
      };
      const stalled = await upload(false);
      assert.match(stalled, /^HTTP\/1.1 504 /);
      const error = JSON.parse(stalled.split("\r\n\r\n")[1]!).error;
      assert.equal(error.code, "upstream-timeout");
      assert.equal(error.upstream, "not-sent");
      assert.equal(sent, 0);
      assert.match(await upload(true), /^HTTP\/1.1 200 /);
      assert.equal(sent, 1);
    } finally {
      await f.close();
      await outbound.close();
    }
  });
}
