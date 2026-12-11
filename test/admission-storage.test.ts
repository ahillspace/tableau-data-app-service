import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { activateAdmission } from "../src/identity/admission.ts";
import { load, runApi, runWorker } from "../src/main.ts";
import { Log } from "../src/platform/log.ts";
import { HerokuStorageHost } from "../src/storage/heroku.ts";
import { WORKSPACES } from "../src/storage/service.ts";
import { caCert, freshDatabase, sealingKeysEnv, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { storageHostHarness } from "./support/storage-host.ts";
import { TableauStandIn } from "./support/tableau.ts";

async function until(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 45_000;
  while (!(await check())) {
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
    await delay(100);
  }
}

test("an author removed after enrollment cannot publish and the worker removes all three private logins", async (t) => {
  const core = await freshDatabase();
  t.after(core.close);
  const tableau = await new TableauStandIn().start();
  t.after(() => tableau.close());
  const auth = await identityHarness(core.db, tableau);
  t.after(auth.close);
  const author = {
    userName: "author@example.org",
    userId: "author",
    siteId: "site-a",
    siteContentUrl: "alpha",
  };
  const { cookie } = await tableauSignIn(auth, tableau, author);
  const { bearer, principal } = await appSignIn(auth, cookie);
  const { host, pool, url, tls, registry, operator, binding } = await storageHostHarness(t);
  // The provider alone creates the logins. Run both production roles against separate TLS databases.
  for (const method of ["inventory", "inspect", "create", "rotate", "destroy"] as const)
    t.mock.method(HerokuStorageHost.prototype, method, host[method].bind(host));
  await registry.setCreatorSite(operator, principal.trustedSiteId, true);
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  const env = {
    DATABASE_URL: core.url,
    DATABASE_CA_CERT: caCert(),
    SEALING_KEYS: sealingKeysEnv(testKeys()),
    BOOTSTRAP: JSON.stringify({
      deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
      firstOperator: {
        deploymentId: DEPLOYMENT,
        siteContentUrl: "alpha",
        username: "op@example.com",
      },
      publicOrigin: SERVICE_ORIGIN,
    }),
    PORT: "0",
    WORKER_HEALTH_PORT: "0",
    STORAGE_DATABASE_URL: url.href,
    STORAGE_DATABASE_CA_CERT: tls.ca,
    STORAGE_ROLE_PROVISIONING: "supplied",
    STORAGE_HOST_AUTOMATION: "heroku",
    STORAGE_HEROKU_APP_ID: binding.appId,
    STORAGE_HEROKU_ADDON_ID: binding.addonId,
    STORAGE_HEROKU_TOKEN: "test-only-host-token",
  };
  const create = (port: number) =>
    fetch(`http://127.0.0.1:${port}${WORKSPACES}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "tableau-service-authorization": `Bearer ${bearer}`,
      },
      body: JSON.stringify({ label: "Purchasing", creationKey: "purchases" }),
    });
  const settings = load(env, log);
  const api = await runApi(settings);
  try {
    const worker = await runWorker(settings);
    try {
      await until(async () => (await registry.automation!.status(pool)).ready, "host probe");
      const accepted = await create(api.port);
      assert.equal(accepted.status, 202, await accepted.text());
      await until(
        async () => (await registry.automation!.status(pool)).operations[0]?.state === "ready",
        "offline enrollment",
      );
      assert.equal(host.credentials.size, 3);
    } finally {
      await worker.stop();
    }
  } finally {
    await api.stop();
  }

  const restricted = load(
    {
      ...env,
      TDAS_ADMISSION_POLICY: JSON.stringify({
        sites: [{ deploymentId: DEPLOYMENT, siteId: author.siteId, usernames: ["op@example.com"] }],
      }),
    },
    log,
  );
  await activateAdmission(core.db, restricted.policy);
  // Advance the next scheduled admission check, without waiting a minute for the worker clock.
  await pool.query(
    "update storage_control.host_operations set due_at=clock_timestamp() where state='ready'",
  );
  const replica = await runApi(restricted);
  try {
    const refused = await create(replica.port);
    assert.equal(refused.status, 403, await refused.text());
    const worker = await runWorker(restricted);
    try {
      await until(async () => host.credentials.size === 0, "cleanup after policy change");
    } finally {
      await worker.stop();
    }
  } finally {
    await replica.stop();
  }
  assert.equal((await pool.query("select from storage_control.workspaces")).rowCount, 0);
  assert.equal(host.mutations.filter((x) => x.startsWith("destroy:")).length, 3);
  assert.doesNotMatch(lines.join(" "), /test-only-host-token|test-owner/);
});
