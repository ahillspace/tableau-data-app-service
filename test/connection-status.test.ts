import assert from "node:assert/strict";
import { test } from "node:test";
import { intakeFixture } from "./support/intake.ts";

test("status counts elapsed connection authorization consistently without requiring checkout", async () => {
  const f = await intakeFixture();
  try {
    await f.c.definitions.create("test", {
      id: "short-authorization",
      displayName: "Short authorization",
      ownership: "personal",
      audience: [f.siteId],
      authentication: { method: "static" },
      apiHosts: ["https://provider.example"],
      reauthorizationInterval: 60,
    });
    await f.c.connections.setPersonalCredential(f.app.principal, "short-authorization", {
      kind: "token",
      value: "fixture-key",
    });
    assert.deepEqual((await f.operations.status()).connections.value, {
      connected: 1,
      "needs-authorization": 0,
      disconnected: 0,
    });
    f.h.clock.offsetMs += 61_000;
    assert.deepEqual((await f.operations.status()).connections.value, {
      connected: 0,
      "needs-authorization": 1,
      disconnected: 0,
    });
    const expired = await f.c.connections.listConnections({
      status: "needs-authorization",
      limit: 1,
    });
    assert.equal(expired.length, 1);
    assert.equal(expired[0]?.status, "needs-authorization");
    assert.equal((await f.c.connections.listConnections({ status: "connected" })).length, 0);
    assert.equal(
      (await f.db.selectFrom("connections").select("status").executeTakeFirstOrThrow()).status,
      "connected",
    );
  } finally {
    await f.close();
  }
});
