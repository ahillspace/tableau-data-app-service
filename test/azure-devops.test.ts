import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { azuredevopsProvider } from "../src/extensions/azure-devops/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const projectId = "12345678-1234-4234-8234-123456789abc";
const options = { organization: "fabrikam", projectId };
const op = (name: string) => {
  const o = azuredevopsProvider.operations.find((x) => x.name === name);
  assert.ok(o);
  return o;
};
const template = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
  );
const response = (v: unknown, status = 200, headers: [string, string][] = []) => ({
  status,
  headers,
  body: Readable.from([JSON.stringify(v)]),
});
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
  headers: [string, string][] = [],
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(
      name === "azure-devops.projects.list"
        ? { organization: "fabrikam" }
        : name === "azure-devops.analytics.work-items"
          ? { organization: "fabrikam", projectName: "Project One" }
          : options,
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(v, 200, headers);
      },
    },
  });
}
test("Azure DevOps PAT Basic and Entra Bearer presets keep org origins separate and use correct resource", () => {
  new Extensions({ providerPackages: [azuredevopsProvider] });
  for (const name of ["azure-devops-pat", "azure-devops-oauth"]) {
    const t = template(name);
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.equal(t.definition.apiHosts.length, 3);
    assert.ok(t.definition.apiHosts.every((h: string) => new URL(h).hostname.endsWith(".invalid")));
    const r = { target: "/_apis/projects", headers: [] as [string, string][] };
    placeCredential(
      r,
      t.definition.credentialPlacement,
      name.endsWith("pat")
        ? { input: { kind: "basic", username: "pat", password: "fixture" } }
        : { input: { kind: "token", value: "fixture" } },
    );
    assert.deepEqual(r.headers, [
      [
        "authorization",
        name.endsWith("pat")
          ? `Basic ${Buffer.from("pat:fixture").toString("base64")}`
          : "Bearer fixture",
      ],
    ]);
  }
  const t = template("azure-devops-oauth");
  assert.equal(t.definition.authentication.pkce, "S256");
  assert.ok(t.definition.scopes.includes("499b84ac-1321-427f-aa17-267ca6975798/.default"));
  assert.equal(
    op("azure-devops.builds.get").options.safeParse({ ...options, organization: "../elsewhere" })
      .success,
    false,
  );
});
test("Azure DevOps normal reporting routes preserve opaque continuation headers and project context", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const p = await invoke(
    "azure-devops.projects.list",
    { top: 10 },
    { count: 1, value: [{ id: projectId, name: "Project", url: "private" }] },
    capture,
    [["X-MS-ContinuationToken", "10"]],
  );
  assert.deepEqual(p, {
    count: 1,
    value: [{ id: projectId, name: "Project" }],
    continuationToken: "10",
  });
  await invoke(
    "azure-devops.builds.list",
    { definitionId: 3, continuationToken: "opaque+/=" },
    {
      count: 1,
      value: [{ id: 4, status: "completed", result: "failed", logs: { url: "private" } }],
    },
    capture,
    [["x-ms-continuationtoken", "next"]],
  );
  await invoke("azure-devops.builds.get", { buildId: 4 }, { id: 4, result: "failed" }, capture);
  await invoke(
    "azure-devops.pipelines.list",
    {},
    { count: 1, value: [{ id: 3, name: "CI", url: "private" }] },
    capture,
  );
  await invoke(
    "azure-devops.releases.list",
    {},
    { count: 1, value: [{ id: 5, name: "Release", variables: { secret: "private" } }] },
    capture,
  );
  assert.equal(requests.length, 5);
  assert.equal(requests[0]!.host, "https://dev.azure.com/fabrikam");
  assert.equal(requests[4]!.host, "https://vsrm.dev.azure.com/fabrikam");
  assert.equal(requests[4]!.path, `/${projectId}/_apis/release/releases?api-version=7.1&%24top=50`);
  assert.equal(
    new URL(requests[1]!.path, "https://unit.invalid").searchParams.get("continuationToken"),
    "opaque+/=",
  );
});
test("Azure DevOps WIQL returns IDs then a separate bounded fields fetch at the same asOf", async () => {
  const requests: ProviderRequest[] = [];
  const asOf = "2026-11-24T00:00:00Z";
  const wiql = (await invoke(
    "azure-devops.work-items.wiql",
    { query: "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project" },
    { queryType: "flat", asOf, workItems: [{ id: 1, url: "private" }, { id: 2 }] },
    (r) => requests.push(r),
  )) as { workItems: { id: number }[]; asOf: string };
  await invoke(
    "azure-devops.work-items.batch",
    { ids: wiql.workItems.map((x) => x.id), asOf: wiql.asOf },
    {
      count: 2,
      value: [
        { id: 1, fields: { "System.Title": "One" } },
        { id: 2, fields: { "System.Title": "Two" } },
      ],
    },
    (r) => requests.push(r),
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.method, "POST");
  assert.ok(requests[1]!.path.endsWith("/wit/workitemsbatch?api-version=7.1"));
  assert.deepEqual(JSON.parse(String(requests[1]!.body)), {
    ids: [1, 2],
    fields: ["System.Id", "System.Title", "System.WorkItemType", "System.State"],
    errorPolicy: "Fail",
    asOf,
  });
  await assert.rejects(
    invoke(
      "azure-devops.work-items.batch",
      { ids: [1, 2] },
      { count: 1, value: [{ id: 1, fields: {} }] },
    ),
    { code: "provider-invalid-response" },
  );
  assert.equal(
    op("azure-devops.work-items.batch").input.safeParse({
      ids: Array.from({ length: 201 }, (_, i) => i + 1),
    }).success,
    false,
  );
});
test("Azure Analytics fixed v2 projection rejects foreign/mutated next links before output or requests", async () => {
  const params = new URLSearchParams({
    $select: "WorkItemId,Title,WorkItemType,State,CreatedDate,ChangedDate",
    $orderby: "WorkItemId asc",
    $top: "1000",
    $skiptoken: "opaque+/=",
  });
  const next = `https://analytics.dev.azure.com/fabrikam/Project%20One/_odata/v2.0/WorkItems?${params}`;
  let request: ProviderRequest | undefined;
  const v = {
    value: [{ WorkItemId: 1, Title: "One", unexpected: "private" }],
    "@odata.nextLink": next,
  };
  const result = await invoke("azure-devops.analytics.work-items", {}, v, (r) => {
    request = r;
  });
  assert.equal(request?.host, "https://analytics.dev.azure.com/fabrikam");
  assert.ok(!JSON.stringify(result).includes("private"));
  await invoke("azure-devops.analytics.work-items", { cursor: next }, { value: [] }, (r) => {
    request = r;
  });
  assert.equal(
    new URL(request!.path, "https://unit.invalid").searchParams.get("$skiptoken"),
    "opaque+/=",
  );
  for (const bad of [
    next.replace("analytics.dev.azure.com", "evil.example"),
    next.replace("fabrikam/", "other/"),
    next.replace("v2.0/", "v4.0-preview/"),
    next.replace("WorkItems?", "Users?"),
    next + "&%24filter=State%20eq%20%27Closed%27",
  ]) {
    await assert.rejects(
      invoke("azure-devops.analytics.work-items", { cursor: bad }, { value: [] }),
      { code: "invalid-input" },
    );
    await assert.rejects(
      invoke("azure-devops.analytics.work-items", {}, { value: [], "@odata.nextLink": bad }),
      { code: "provider-invalid-response" },
    );
  }
});
test("Azure DevOps Entra protocol encodes secret/PKCE once and maps expiry/rotated refresh token", async () => {
  const definition = template("azure-devops-oauth").definition as ConnectionDefinition;
  let calls = 0;
  const now = new Date("2026-11-24T00:00:00Z");
  const outbound = {
    async request(url: URL, r: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), "https://identity.invalid/oauth2/v2.0/token");
      const p = new URLSearchParams(r.body);
      assert.equal(p.get("client_id"), "YOUR_APPLICATION_CLIENT_ID");
      assert.equal(p.get("client_secret"), "fixture-secret");
      assert.equal(p.get("code_verifier"), "fixture-verifier");
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        expires_in: 3600,
      });
    },
  } as unknown as Outbound;
  const r = await tokenRequest(
    outbound,
    definition,
    { clientSecret: "fixture-secret" },
    {
      grant_type: "authorization_code",
      code: "fixture",
      code_verifier: "fixture-verifier",
      redirect_uri: "https://service.test/callback",
    },
    false,
    now,
    AbortSignal.timeout(1000),
  );
  assert.ok(definition.authentication.method === "authorization_code");
  const tokens = readTokens(definition.authentication.response, r, now);
  assert.equal(tokens.kind, "ok");
  if (tokens.kind === "ok") assert.equal(tokens.credential.expiresAt, "2026-11-24T01:00:00.000Z");
  assert.equal(calls, 1);
});
test("Azure DevOps HTTP429 never triggers a second call or empty success", async () => {
  let calls = 0;
  const o = op("azure-devops.projects.list");
  await assert.rejects(
    o.run({
      input: o.input.parse({}),
      options: { organization: "fabrikam" },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({ message: "private" }, 429);
        },
      },
    }),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
