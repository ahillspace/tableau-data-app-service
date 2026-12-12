import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { discoveryRoutes } from "../src/http/routes/discovery.ts";
import type { Services } from "../src/http/services.ts";
import { load, type Running, runApi } from "../src/main.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { loadSettings } from "../src/platform/settings.ts";
import { freshDatabase, sealingKeysEnv, testKeys } from "./support/db.ts";
import {
  appSignIn,
  DEPLOYMENT,
  identityHarness,
  operatorSignIn,
  SERVICE_ORIGIN,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn } from "./support/tableau.ts";

const pages = [
  "/v1/tools/example/index.html",
  "/v1/tools/specification.html",
  "/v1/tools/providers/slack.html",
];
const pageAssets = [
  "/v1/tools/providers/slack-reference.js",
  "/v1/tools/providers/slack-reference.css",
];
const pageLinks = [
  "sdkExample",
  "documentation",
  "slackReference",
  "viewerSignIn",
  "operatorSignIn",
];
const contract = "/v1/tools/specification.html#documents/fixture";
const release = fileURLToPath(new URL("../dist/release/", import.meta.url));
const releasedPages = ["example/index.html", "specification.html", "providers/slack.html"];
const auth = (bearer: string) => ({ "tableau-service-authorization": `Bearer ${bearer}` });
const operatorUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "operator",
  userName: "op@example.com",
};

/** Every service-relative path anywhere in a JSON value. */
function paths(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === "string" && value.startsWith("/")) found.add(value);
  else if (Array.isArray(value)) for (const entry of value) paths(entry, found);
  else if (value && typeof value === "object")
    for (const entry of Object.values(value)) paths(entry, found);
  return found;
}

test("TOOLS_HTML_ENABLED defaults to false and accepts only true or false", () => {
  const env = {
    DATABASE_URL: "postgresql://u:p@db.example:5432/x",
    SEALING_KEYS: sealingKeysEnv(testKeys()),
    PUBLIC_ORIGIN: "https://service.example",
    BOOTSTRAP: "/etc/tdas/bootstrap.json",
  };
  assert.equal(loadSettings(env).toolsHtmlEnabled, false);
  assert.equal(loadSettings({ ...env, TOOLS_HTML_ENABLED: "" }).toolsHtmlEnabled, false);
  assert.equal(loadSettings({ ...env, TOOLS_HTML_ENABLED: "true" }).toolsHtmlEnabled, true);
  assert.equal(loadSettings({ ...env, TOOLS_HTML_ENABLED: "false" }).toolsHtmlEnabled, false);
  try {
    loadSettings({ ...env, TOOLS_HTML_ENABLED: "no" });
    assert.fail("expected a failure");
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.deepEqual(error.fields, [{ path: "TOOLS_HTML_ENABLED", rule: "one-of:true|false" }]);
  }
});

test("omitted HTML configuration leaves only the minimal anonymous bootstrap", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await discoveryRoutes(app, {} as Services);
  const discovery = (await app.inject("/v1/discovery")).json();
  assert.deepEqual(Object.keys(discovery).sort(), ["cli", "links"]);
  assert.deepEqual(Object.keys(discovery.links).sort(), ["sdk", "sdkContractTypes", "sdkTypes"]);
  assert.equal(discovery.cli.href, "/v1/tools/tdas-cli.tgz");
  for (const href of [...pages, ...pageAssets])
    assert.equal((await app.inject(href)).statusCode, 404, href);
});

test("explicit HTML opt-in keeps the anonymous sign-in shell without package inventory links", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await discoveryRoutes(app, { toolsHtmlEnabled: true } as Services);
  const discovery = (await app.inject("/v1/discovery")).json();
  for (const key of ["sdkExample", "documentation", "viewerSignIn", "operatorSignIn"])
    assert.ok(discovery.links[key], key);
  for (const key of ["providerCatalog", "slackCapabilities", "slackReference"])
    assert.equal(discovery.links[key], undefined, key);
  for (const href of [...pages, ...pageAssets]) {
    const response = await app.inject(href);
    assert.equal(response.statusCode, 200, href);
  }
  for (const href of pages)
    assert.match((await app.inject(href)).headers["content-type"] as string, /^text\/html/);
});

test("with TOOLS_HTML_ENABLED=false no advertised route serves HTML and the pages may be absent", {
  timeout: 25000,
}, async (t) => {
  const dir = await mkdtemp(join(release, ".tdas-tools-html-"));
  const moved: string[] = [];
  t.after(async () => {
    await Promise.all(
      moved.map((file, index) => rename(join(dir, `page-${index}`), join(release, file))),
    );
    await rm(dir, { recursive: true, force: true });
  });
  // Keep renames on the release filesystem and restore every successfully moved page on failure.
  for (const [index, file] of releasedPages.entries()) {
    await rename(join(release, file), join(dir, `page-${index}`));
    moved.push(file);
  }
  const database = await freshDatabase();
  const tableau = await new TableauStandIn().start();
  const identity = await identityHarness(database.db, tableau);
  const servers: Running[] = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    await identity.close();
    await tableau.close();
    await database.close();
  });
  const bootstrapPath = join(dir, "bootstrap.json");
  await writeFile(
    bootstrapPath,
    JSON.stringify({
      publicOrigin: SERVICE_ORIGIN,
      deployments: [{ id: DEPLOYMENT, kind: "tableau-cloud", podOrigin: tableau.origin }],
      firstSite: { deploymentId: DEPLOYMENT, contentUrl: "alpha" },
      firstOperator: {
        deploymentId: DEPLOYMENT,
        siteContentUrl: "alpha",
        username: operatorUser.userName,
      },
    }),
  );
  const loaded = load(
    {
      DATABASE_URL: database.url,
      DATABASE_CA_CERT: process.env.TDAS_TEST_PG_CA,
      SEALING_KEYS: sealingKeysEnv(testKeys()),
      BOOTSTRAP: bootstrapPath,
      TOOLS_HTML_ENABLED: "false",
    },
    new Log(() => {}),
  );
  loaded.settings.port = 0;
  const server = await runApi(loaded, [
    {
      id: "fixture",
      contractHref: contract,
      publicHref: "/v1/fixture",
      open: () => ({
        routes(scope) {
          scope.get("/v1/fixture", async () => ({ fixture: true }));
        },
        discover: () => ({ state: "available", actions: [{ method: "GET", href: "/v1/fixture" }] }),
      }),
    },
  ]);
  servers.push(server);
  const request = (path: string, bearer?: string) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, bearer ? { headers: auth(bearer) } : {});

  for (const href of [...pages, ...pageAssets]) {
    const response = await request(href);
    assert.equal(response.status, 404, href);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  }

  const anonymous = await (await request("/v1/discovery")).json();
  for (const key of pageLinks) assert.equal(anonymous.links[key], undefined, key);
  assert.deepEqual(Object.keys(anonymous.links).sort(), ["sdk", "sdkContractTypes", "sdkTypes"]);
  assert.equal(anonymous.publicServices, undefined);
  assert.equal(anonymous.serverVersion, undefined);
  assert.equal(anonymous.cli.version, undefined);
  for (const href of ["/v1/tools/providers/index.json", "/v1/tools/providers/slack.json"])
    assert.equal((await request(href)).status, 401);

  const signedIn = await tableauSignIn(identity, tableau, operatorUser);
  const viewer = await appSignIn(identity, signedIn.cookie);
  const operator = await operatorSignIn(identity, signedIn.cookie);
  const viewerView = await (await request("/v1/discovery", viewer.bearer)).json();
  const catalogResponse = await request(viewerView.links.providerCatalog, viewer.bearer);
  const catalogBody = await catalogResponse.text();
  assert.equal(
    createHash("sha256").update(catalogBody).digest("hex"),
    viewerView.assetSha256[viewerView.links.providerCatalog],
  );
  const catalog = JSON.parse(catalogBody);
  assert.ok(catalog.packages.some((p: { id: string }) => p.id === "slack"));
  assert.ok(catalog.packages.every((p: object) => !("guide" in p) && !("reference" in p)));
  assert.equal(viewerView.cli.version, viewerView.serverVersion);
  assert.deepEqual(viewerView.publicServices, [{ id: "fixture", href: "/v1/fixture" }]);
  for (const href of Object.keys(viewerView.assetSha256))
    assert.ok(!/\.html|slack-reference/.test(href), href);
  for (const bearer of [viewer.bearer, operator.bearer])
    for (const href of ["/v1/tools/providers/index.json", "/v1/tools/providers/slack.json"])
      assert.equal((await request(href, bearer)).status, 200);
  const views = [
    { body: anonymous, bearer: undefined },
    { body: catalog, bearer: viewer.bearer },
    { body: viewerView, bearer: viewer.bearer },
    {
      body: await (await request("/v1/discovery", operator.bearer)).json(),
      bearer: operator.bearer,
    },
  ];
  assert.equal(views[2]?.body.services[0].id, "fixture");
  assert.equal(views[2]?.body.services[0].contractHref, undefined);
  assert.ok(views[3]?.body.operator);
  let crawled = 0;
  for (const { body, bearer } of views) {
    assert.doesNotMatch(JSON.stringify(body), /\.html/);
    for (const href of paths(body)) {
      const response = await request(href, bearer);
      await response.arrayBuffer();
      assert.doesNotMatch(response.headers.get("content-type") ?? "", /text\/html/, href);
      crawled++;
    }
  }
  assert.ok(crawled > 10, `crawled ${crawled} advertised routes`);
});
