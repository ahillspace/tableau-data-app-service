import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { API_MAJOR, defineOperation } from "../src/extensions/provider.ts";
import { standardTokenResponse } from "./support/definitions.ts";
import { intakeFixture } from "./support/intake.ts";

test("viewer operation discovery identifies missing operator secret setup without exposing secret details", async () => {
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
      operations: { "readiness.read": { enabled: true, contractMajor: 1, options: {} } },
      secrets: { clientSecret: "fixture-secret" },
    });
    const discover = async () =>
      (await (await f.call("/v1/discovery", { bearer: f.app.bearer })).json()).providers[0]
        .operations[0];
    assert.equal((await discover()).state, "available");
    view = await f.c.definitions.setSecrets("test", "machine", {
      expectedVersion: view.version,
      secrets: { clientSecret: null },
    });
    const missing = await discover();
    assert.equal(missing.state, "setup_required");
    assert.equal(missing.reason, "operator-setup-required");
    assert.equal(JSON.stringify(missing).includes("clientSecret"), false);
    assert.equal(JSON.stringify(missing).includes("fixture-secret"), false);
    await f.c.definitions.setSecrets("test", "machine", {
      expectedVersion: view.version,
      secrets: { clientSecret: "replacement" },
    });
    assert.equal((await discover()).state, "available");
  } finally {
    await f.close();
  }
});
