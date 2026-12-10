import assert from "node:assert/strict";
import { connect } from "node:net";
import { test } from "node:test";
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
