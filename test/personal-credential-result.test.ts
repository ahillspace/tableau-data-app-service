import assert from "node:assert/strict";
import { test } from "node:test";
import type { Definition } from "../src/sdk/index.ts";
import { json, standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";
import { restorableService } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

test("personal credential writes return their committed definition through HTTP and the installed SDK", {
  timeout: 20_000,
}, async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  let entered = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let lookupStatus = 200;
  let replacement = false;
  const provider = await standIn((_request, response) => {
    if (replacement) {
      json(response, 200, { id: "account-2", name: "Account two" });
      return;
    }
    entered.resolve();
    void release.promise.then(() =>
      json(response, lookupStatus, { id: "account-1", name: "Account one" }),
    );
  });
  t.after(() => provider.close());
  let envelope: { definition: Definition } | undefined;
  const service = await restorableService(
    {
      origin: f.origin,
      appId: "credential-result",
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method === "PUT") {
          assert.equal(response.status, 200);
          envelope = await response.clone().json();
        }
        return response;
      },
    },
    f.operator.cookie,
    createService,
  );
  assert.equal(await service.restore(), true);

  for (const change of [
    "no-lookup",
    "none",
    "failure",
    "rename",
    "disconnect",
    "disable",
    "retire",
    "replace",
  ]) {
    await t.test(change, async () => {
      entered = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      lookupStatus = change === "failure" ? 503 : 200;
      envelope = undefined;
      replacement = false;
      const id = `credential-${change}`;
      const definition = await f.c.definitions.create("test", {
        id,
        displayName: "Original name",
        ownership: "personal",
        audience: [f.siteId],
        authentication: { method: "static" },
        scopes: ["read"],
        apiHosts: [provider.origin],
        privateHosts: true,
        ...(change === "no-lookup"
          ? {}
          : {
              accountLookup: {
                url: `${provider.origin}/account`,
                method: "GET",
                credential: "accessToken",
                encoding: "query",
                response: { successStatuses: [200] },
                id: [["id"]],
                name: [["name"]],
              },
            }),
      });
      const writing = service.setCredential(id, { kind: "token", value: "synthetic-key" });
      try {
        if (change !== "no-lookup") await entered.promise;
        if (change === "rename" || change === "disable")
          await f.c.definitions.patch("test", id, {
            expectedVersion: definition.version,
            ...(change === "rename" ? { displayName: "Later name" } : { enabled: false }),
          });
        if (change === "disconnect") await service.disconnect(id);
        if (change === "retire")
          await f.c.definitions.retire("test", id, { expectedVersion: definition.version });
        if (change === "replace") {
          replacement = true;
          const second = await service.setCredential(id, { kind: "token", value: "second-key" });
          assert.deepEqual(second.account, { id: "account-2", name: "Account two" });
        }
      } finally {
        release.resolve();
      }
      const result = await writing;
      assert.ok(result, "a committed write always returns a definition");
      assert.deepEqual(envelope, { definition: result });
      assert.equal(result.id, id);
      assert.equal(result.displayName, "Original name");
      assert.equal(result.status, "connected");
      assert.deepEqual(result.scopes, ["read"]);
      assert.ok(result.authorizedAt);
      assert.deepEqual(
        result.account,
        change === "none" || change === "rename" ? { id: "account-1", name: "Account one" } : null,
      );
      const current = await service.definitions();
      if (change === "disable" || change === "retire")
        assert.equal(
          current.some((item) => item.id === id),
          false,
        );
      if (change === "disconnect")
        assert.equal(current.find((item) => item.id === id)?.status, "not-connected");
      if (change === "replace")
        assert.deepEqual(current.find((item) => item.id === id)?.account, {
          id: "account-2",
          name: "Account two",
        });
      if (change === "rename")
        assert.equal(current.find((item) => item.id === id)?.displayName, "Later name");
    });
  }
});
