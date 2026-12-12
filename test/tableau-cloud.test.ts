import assert from "node:assert/strict";
import { test } from "node:test";
import { TableauCloudAdapter } from "../src/identity/tableau-cloud.ts";
import { parseBootstrap } from "../src/platform/bootstrap.ts";
import { Outbound } from "../src/platform/outbound.ts";
import { pkceChallenge, randomToken } from "../src/platform/secrets.ts";
import { loopback, testCa } from "./support/https.ts";
import { testOutbound } from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

const viewer = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-a",
  userName: "alice@example.com",
};

async function complete(adapter: TableauCloudAdapter, tableau: TableauStandIn) {
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const redirectUri = "https://service.test/tableau/callback";
  const authorization = adapter.authorizationUrl({
    state,
    nonce,
    codeChallenge: pkceChallenge(verifier),
    redirectUri,
  });
  return await adapter.complete({
    callback: tableau.authorize(authorization, viewer),
    state,
    nonce,
    verifier,
    redirectUri,
  });
}

test("Tableau sign-in accepts bootstrap pod origins with or without a trailing slash", async (t) => {
  const tableau = await new TableauStandIn().start();
  const outbound = testOutbound();
  t.after(async () => {
    await outbound.close();
    await tableau.close();
  });
  for (const suffix of ["", "/"]) {
    const bootstrap = parseBootstrap({
      deployments: [
        { id: "cloud", kind: "tableau-cloud", podOrigin: `${tableau.origin}${suffix}` },
      ],
      firstSite: { deploymentId: "cloud", contentUrl: "alpha" },
      firstOperator: {
        deploymentId: "cloud",
        siteContentUrl: "alpha",
        username: "op@example.com",
      },
    });
    const adapter = new TableauCloudAdapter({
      deploymentId: "cloud",
      podOrigin: bootstrap.deployments[0]!.podOrigin,
      clientId: tableau.clientId,
      fetch: outbound.fetcher(true),
      metadata: tableau.metadata,
    });
    assert.deepEqual(await complete(adapter, tableau), { ...viewer, email: undefined });
  }
});

test("Tableau outages retain their retryable classification at every sign-in step", async (t) => {
  const tableau = await new TableauStandIn().start();
  const outbound = testOutbound();
  t.after(async () => {
    await outbound.close();
    await tableau.close();
  });
  for (const fault of ["tokenStatus", "jwksStatus", "userinfoStatus", "sessionStatus"] as const) {
    await t.test(fault, async () => {
      const adapter = new TableauCloudAdapter({
        deploymentId: "cloud",
        podOrigin: tableau.origin,
        clientId: tableau.clientId,
        fetch: outbound.fetcher(true),
        metadata: tableau.metadata,
      });
      tableau.faults = { [fault]: 503 };
      await assert.rejects(complete(adapter, tableau), {
        code: "tableau-unavailable",
        status: 503,
      });
      tableau.faults = {};
      assert.deepEqual(await complete(adapter, tableau), { ...viewer, email: undefined });
    });
  }
});

test("Tableau response body failures distinguish transport outages from malformed replies at each endpoint", async (t) => {
  const tableau = await new TableauStandIn().start();
  const outbound = new Outbound({
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    idleTimeoutMs: 100,
    resolver: loopback,
    extraCa: [testCa()],
  });
  t.after(async () => {
    await outbound.close();
    await tableau.close();
  });
  for (const endpoint of ["token", "jwks", "userinfo", "session"] as const) {
    for (const kind of ["stall", "interrupt", "malformed"] as const) {
      await t.test(`${endpoint} ${kind}`, async () => {
        // Each adapter owns fresh OAuth metadata, so signing-key caching cannot skip a fault.
        const adapter = new TableauCloudAdapter({
          deploymentId: "cloud",
          podOrigin: tableau.origin,
          clientId: tableau.clientId,
          fetch: outbound.fetcher(true),
          metadata: tableau.metadata,
        });
        tableau.faults = { bodyFailure: { endpoint, kind } };
        await assert.rejects(
          complete(adapter, tableau),
          kind === "malformed"
            ? { code: "identity-verification-failed", status: 401 }
            : { code: "tableau-unavailable", status: 503 },
        );
        tableau.faults = {};
        assert.deepEqual(await complete(adapter, tableau), { ...viewer, email: undefined });
      });
    }
  }
});
