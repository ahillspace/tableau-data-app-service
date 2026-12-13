import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { API_MAJOR, defineOperation } from "../src/extensions/provider.ts";
import { standardTokenResponse } from "./support/definitions.ts";
import { intakeFixture } from "./support/intake.ts";

test("discovery separates shared authorization from operator secret setup without exposing viewer secret details", async () => {
  const f = await intakeFixture(false, [
    {
      id: "readiness",
      version: "1.0.0",
      apiMajor: API_MAJOR,
      operations: [
        defineOperation({
          name: "readiness.read",
          contractMajor: 1,
          description: "Read ordinary fixture data",
          requirements: { connection: true },
          example: {},
          options: z.object({}),
          input: z.object({}),
          output: z.object({}),
          run: async () => ({}),
        }),
      ],
    },
  ]);
  try {
    let view = await f.c.definitions.create("test", {
      id: "machine",
      displayName: "Machine",
      ownership: "shared",
      audience: [f.siteId],
      apiHosts: ["https://provider.example"],
      authentication: {
        method: "client_credentials",
        tokenEndpoint: "https://provider.example/token",
        clientAuthentication: { method: "client_secret_post", clientId: "fixture" },
        response: standardTokenResponse,
        scopeParameter: { name: "scope", separator: " " },
      },
      reauthorizationInterval: 60,
      operations: { "readiness.read": { enabled: true, contractMajor: 1, options: {} } },
      secrets: { clientSecret: "fixture-secret" },
    });
    const operatorDiscover = async () =>
      (await (await f.call("/v1/discovery")).json()).providers[0];
    const viewerConnection = async () =>
      (await (await f.call("/v1/discovery", { bearer: f.app.bearer })).json()).providers[0]
        .connection;
    const authorizedAt = (await viewerConnection()).authorizedAt;
    assert.equal((await operatorDiscover()).connection.status, "connected");
    const discover = async () =>
      (await (await f.call("/v1/discovery", { bearer: f.app.bearer })).json()).providers[0]
        .operations[0];
    assert.equal((await discover()).state, "available");
    view = await f.c.definitions.setSecrets("test", "machine", {
      expectedVersion: view.version,
      secrets: { clientSecret: null },
    });
    const operatorMissing = await operatorDiscover();
    assert.deepEqual(operatorMissing.setup.missing, ["secrets.clientSecret"]);
    assert.equal(operatorMissing.connectionCounts.connected, 1);
    assert.equal(operatorMissing.connectionCounts.needsAuthorization, 0);
    assert.equal(operatorMissing.connection.status, "connected");
    assert.equal(operatorMissing.operations[0].state, "setup_required");
    const missing = await discover();
    assert.equal(missing.state, "setup_required");
    assert.equal(missing.reason, "operator-setup-required");
    assert.equal(JSON.stringify(missing).includes("clientSecret"), false);
    assert.equal(JSON.stringify(missing).includes("fixture-secret"), false);
    view = await f.c.definitions.setSecrets("test", "machine", {
      expectedVersion: view.version,
      secrets: { clientSecret: "replacement" },
    });
    assert.equal((await discover()).state, "available");
    assert.equal((await operatorDiscover()).connection.status, "connected");
    assert.equal((await viewerConnection()).authorizedAt, authorizedAt);

    await f.c.definitions.setSecrets("test", "machine", {
      expectedVersion: view.version,
      secrets: { clientSecret: null },
    });
    f.h.clock.offsetMs += 60_000;
    const expired = await operatorDiscover();
    assert.deepEqual(expired.setup.missing, ["secrets.clientSecret"]);
    assert.equal(expired.connection.status, "needs-authorization");
    assert.equal(expired.connectionCounts.needsAuthorization, 1);
    const [connection] = await f.c.connections.listConnections({ definitionId: "machine" });
    assert.ok(connection);
    const operator = await f.h.identity.authenticateOperator(f.grant.bearer);
    await f.c.connections.disconnectAny(operator, connection.id);
    assert.equal((await operatorDiscover()).connection.status, "not-connected");
  } finally {
    await f.close();
  }
});
