import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { load, type Running, runApi } from "../src/main.ts";
import { Log } from "../src/platform/log.ts";
import { caCert, freshDatabase, sealingKeysEnv, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

test("Files configured without Storage keeps diagnostics but advertises no absent workspace entry point", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tdas-files-discovery-"));
  const database = await freshDatabase();
  const tableau = await new TableauStandIn().start();
  const identity = await identityHarness(database.db, tableau);
  let runner: Running | undefined;
  t.after(async () => {
    await runner?.stop();
    await identity.close();
    await tableau.close();
    await database.close();
    await rm(root, { recursive: true, force: true });
  });
  runner = await runApi(
    load(
      {
        DATABASE_URL: database.url,
        DATABASE_CA_CERT: caCert(),
        SEALING_KEYS: sealingKeysEnv(testKeys()),
        PORT: "0",
        FILES_BACKEND: "local",
        FILES_LOCAL_ROOT: root,
        BOOTSTRAP: JSON.stringify({
          publicOrigin: SERVICE_ORIGIN,
          deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
          firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
          firstOperator: {
            deploymentId: DEPLOYMENT,
            siteContentUrl: "alpha",
            username: "op@example.com",
          },
        }),
      },
      new Log(() => {}),
    ),
  );
  const signedIn = await tableauSignIn(identity, tableau, {
    siteId: "site-a",
    siteContentUrl: "alpha",
    userId: "operator",
    userName: "op@example.com",
  });
  const operator = await operatorSignIn(identity, signedIn.cookie);
  const viewer = await appSignIn(identity, signedIn.cookie);
  const request = (path: string, bearer?: string) =>
    fetch(`http://127.0.0.1:${runner!.port}${path}`, {
      ...(bearer ? { headers: { "tableau-service-authorization": `Bearer ${bearer}` } } : {}),
    });
  const bootstrap = await (await request("/v1/discovery")).json();
  assert.deepEqual(Object.keys(bootstrap).sort(), ["cli", "links"]);
  const absent = await request("/v1/storage/workspaces", viewer.bearer);
  assert.equal(absent.status, 404, await absent.text());
  const diagnostic = await request("/v1/admin/files", operator.bearer);
  assert.equal(diagnostic.status, 200);
  assert.deepEqual(await diagnostic.json(), {
    state: "unavailable",
    reason: "Files requires Storage to be configured",
  });
  for (const bearer of [viewer.bearer, operator.bearer]) {
    const response = await request("/v1/discovery", bearer);
    assert.equal(response.status, 200);
    const discovery = await response.json();
    assert.equal(
      discovery.services.find((service: { id: string }) => service.id === "files").state,
      "unavailable",
    );
    assert.equal(
      discovery.publicServices?.find((service: { id: string }) => service.id === "files"),
      undefined,
    );
  }
});
