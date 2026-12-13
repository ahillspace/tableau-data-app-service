import assert from "node:assert/strict";
import { test } from "node:test";
import { SIGN_IN_COOKIE } from "../src/http/cookies.ts";
import type { Definition } from "../src/sdk/index.ts";
import { oauthAuthentication } from "./support/definitions.ts";
import { json } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";
import { OAuthStandIn } from "./support/oauth.ts";
import { restorableService } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

test("optional lookup and diagnostic failures preserve committed setup across HTTP owners", {
  timeout: 20_000,
}, async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const other = await f.replica();
  const provider = await new OAuthStandIn().start();
  t.after(() => provider.close());
  let lookupStatus = 200;
  provider.apiHandler = (request, response) =>
    json(response, request.url?.startsWith("/account") ? lookupStatus : 200, {
      id: "synthetic-account",
      name: "Synthetic account",
    });
  const service = await restorableService(
    { origin: f.origin, appId: "lookup-failures" },
    f.operator.cookie,
    createService,
  );
  assert.equal(await service.restore(), true);
  let diagnosticFails = false;
  // The harness's real Log sink writes here after serializing its diagnostic record.
  const sink = t.mock.fn((...lines: string[]) => {
    if (diagnosticFails) throw new Error("synthetic diagnostic sink unavailable");
    return Array.prototype.push.apply(f.c.lines, lines);
  });
  const originalPush = f.c.lines.push;
  f.c.lines.push = sink;
  t.after(() => {
    f.c.lines.push = originalPush;
  });

  for (const owner of ["personal", "operator", "oauth"] as const) {
    for (const lookup of ["success", "failure"] as const) {
      for (const diagnostic of ["working", "throwing"] as const) {
        await t.test(`${owner}, lookup ${lookup}, diagnostic ${diagnostic}`, async () => {
          lookupStatus = lookup === "success" ? 200 : 503;
          diagnosticFails = diagnostic === "throwing";
          const attempts = sink.mock.callCount();
          const id = `${owner}-${lookup}-${diagnostic}`;
          const input = {
            id,
            displayName: "Committed setup",
            ownership: owner === "operator" ? ("shared" as const) : ("personal" as const),
            audience: [f.siteId],
            authentication:
              owner === "oauth" ? oauthAuthentication(provider) : { method: "static" as const },
            apiHosts: [provider.origin],
            privateHosts: true,
            scopes: ["read"],
            accountLookup: {
              url: `${provider.origin}/account`,
              method: "GET" as const,
              credential: "accessToken" as const,
              encoding: "query" as const,
              response: { successStatuses: [200] },
              id: [["id"]],
              name: [["name"]],
            },
            ...(owner === "operator"
              ? { credential: { kind: "token" as const, value: "synthetic-operator-key" } }
              : {}),
          };
          let response: Response | undefined;
          let result: Definition | undefined;
          let failure: unknown;
          let transactionId: string | undefined;
          if (owner === "operator") {
            response = await f.call("/v1/admin/definitions", { body: input });
          } else {
            const definition = await f.c.definitions.create("test", input);
            if (owner === "personal") {
              try {
                result = await service.setCredential(id, { kind: "token", value: "synthetic-key" });
              } catch (error) {
                failure = error;
              }
            } else {
              await f.c.definitions.setSecrets("test", id, {
                expectedVersion: definition.version,
                secrets: { clientSecret: provider.clientSecret },
              });
              const start = await service.request(`/v1/definitions/${id}/connect`, {
                method: "POST",
              });
              assert.equal(start.status, 201);
              const started = await start.json();
              transactionId = started.transactionId;
              const cookie = `${SIGN_IN_COOKIE}=${f.operator.cookie}`;
              const begin = await fetch(`${f.origin}${new URL(started.url).pathname}`, {
                headers: { cookie },
                redirect: "manual",
              });
              assert.equal(begin.status, 302);
              const query = provider.authorize(new URL(begin.headers.get("location")!));
              response = await fetch(`${f.origin}/v1/oauth/callback?${query}`, {
                headers: { cookie },
                redirect: "manual",
              });
            }
          }

          // A separate replica observes custody even when the original response failed.
          const saved = await other.db
            .selectFrom("connections")
            .select(["status", "sealed", "account", "account_name", "scopes"])
            .where("definition_id", "=", id)
            .executeTakeFirstOrThrow();
          assert.equal(saved.status, "connected");
          assert.ok(saved.sealed);
          assert.deepEqual(saved.scopes, ["read"]);
          assert.equal(saved.account, lookup === "success" ? "synthetic-account" : null);
          assert.equal(saved.account_name, lookup === "success" ? "Synthetic account" : null);
          assert.equal(sink.mock.callCount() - attempts, lookup === "failure" ? 1 : 0);
          if (lookup === "failure") {
            const record = JSON.parse(sink.mock.calls.at(-1)!.arguments[0]!);
            assert.equal(record.message, "account lookup failed");
            assert.equal(record.definitionId, id);
            assert.equal(record.errorCode, "account-lookup-failed");
          }
          if (transactionId) {
            const transaction = await other.db
              .selectFrom("connect_transactions")
              .select(["status", "failure"])
              .where("id", "=", transactionId)
              .executeTakeFirstOrThrow();
            assert.deepEqual(transaction, { status: "connected", failure: null });
          }
          assert.equal(
            failure,
            undefined,
            "committed personal setup resolves through the installed SDK",
          );
          if (response) {
            assert.equal(
              response.status,
              owner === "operator" ? 201 : 200,
              await response.clone().text(),
            );
            if (owner === "operator") {
              const { definition } = await response.json();
              assert.equal(definition.id, id);
              assert.equal(definition.credential.set, true);
              assert.equal(definition.setup.state, "ready");
            } else {
              const page = await response.text();
              const posted = /postMessage\((\{.*?\}), "\*"\)/.exec(page)?.[1];
              assert.ok(posted);
              assert.deepEqual(JSON.parse(posted), {
                type: "tableau-service:connect",
                transactionId,
                definitionId: id,
                status: "connected",
              });
            }
          } else {
            assert.ok(result);
            assert.equal(result.id, id);
            assert.equal(result.status, "connected");
            assert.deepEqual(
              result.account,
              lookup === "success" ? { id: "synthetic-account", name: "Synthetic account" } : null,
            );
          }
          assert.equal((await service.fetch(id, "/native", { method: "GET" })).status, 200);
        });
      }
    }
  }
});
