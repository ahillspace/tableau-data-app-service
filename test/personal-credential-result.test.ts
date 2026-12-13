import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { sql } from "kysely";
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

test("personal credential publication uses fresh status after connection locks without renewing authorization", {
  timeout: 20_000,
}, async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const service = await restorableService(
    { origin: f.origin, appId: "credential-publication" },
    f.operator.cookie,
    createService,
  );
  assert.equal(await service.restore(), true);
  let instant = f.h.clock.now().getTime();
  f.h.clock.now = () => new Date(instant);

  for (const lock of ["slot", "previous-row"] as const) {
    for (const expiry of ["aws", "reauthorization"] as const) {
      for (const boundary of [-1, 0, 1]) {
        await t.test(`${lock}, ${expiry}, expiry ${boundary}ms`, async () => {
          const id = `publication-${lock}-${expiry}-${boundary + 1}`;
          const definition = await f.c.definitions.create("test", {
            id,
            displayName: "Publication status",
            ownership: "personal",
            audience: [f.siteId],
            authentication: { method: "static" },
            apiHosts: ["https://ce.us-east-1.amazonaws.com"],
            scopes: ["read"],
            ...(expiry === "aws"
              ? {
                  credentialPlacement: {
                    kind: "aws-sigv4",
                    service: "ce",
                    region: "us-east-1",
                  },
                }
              : { reauthorizationInterval: 60 }),
          });
          const authorizedAt = new Date(instant).toISOString();
          const expiresAt = new Date(instant + 60_000).toISOString();
          const credential =
            expiry === "aws"
              ? ({
                  kind: "aws",
                  accessKeyId: "TESTCREDENTIAL000001",
                  secretAccessKey: "OnlyForSyntheticTests00000000000000000000",
                  sessionToken: "synthetic-session",
                  expiresAt,
                } as const)
              : ({ kind: "token", value: "synthetic-token" } as const);
          if (lock === "previous-row") await service.setCredential(id, credential);
          let writing: Promise<Definition> | undefined;
          try {
            await f.db.transaction().execute(async (holder) => {
              if (lock === "slot") {
                const slot = `connection:${id}:${f.app.principal.identityId}`;
                await sql`select pg_advisory_xact_lock(hashtextextended(${slot}, 0))`.execute(
                  holder,
                );
              } else {
                await holder
                  .selectFrom("connections")
                  .select("id")
                  .where("definition_id", "=", id)
                  .forUpdate()
                  .executeTakeFirstOrThrow();
              }
              writing = service.setCredential(id, credential);
              const deadline = Date.now() + 5000;
              while (true) {
                const { rows } = await sql<{ waiting: boolean }>`select exists (
                  select 1 from pg_stat_activity where datname = current_database()
                    and wait_event_type = 'Lock'
                ) as waiting`.execute(f.db);
                if (rows[0]?.waiting) break;
                assert.ok(Date.now() < deadline, "credential write reaches the real database lock");
                await setTimeout(10);
              }
              // Advance only after the write has validated and is blocked inside replacement.
              instant += 60_000 + boundary;
            });
            assert.ok(writing);
            const result = await writing;
            const expected = boundary < 0 ? "connected" : "needs-authorization";
            assert.equal(result.status, expected);
            assert.equal(result.authorizedAt, authorizedAt);
            assert.equal(result.displayName, definition.displayName);
            assert.deepEqual(result.scopes, ["read"]);
            assert.equal(result.account, null);
            assert.deepEqual(await service.definition(id), result);
            const saved = await f.db
              .selectFrom("connections")
              .select(["authorized_at", "credential_expires_at"])
              .where("definition_id", "=", id)
              .where("status", "=", "connected")
              .executeTakeFirstOrThrow();
            assert.equal(saved.authorized_at.toISOString(), authorizedAt);
            assert.equal(
              saved.credential_expires_at?.toISOString() ?? null,
              expiry === "aws" ? expiresAt : null,
            );
          } finally {
            // The holder has released its lock even when an assertion above fails.
            await writing?.catch(() => {});
          }
        });
      }
    }
  }
});
