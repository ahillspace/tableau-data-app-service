import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { dbtcloudProvider } from "../src/extensions/dbt-cloud/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { apiOrigin: "https://account.dbt.example", accountId: 123 };
const discoveryOptions = { apiOrigin: "https://account.metadata.example", environmentId: 456 };
const op = (name: string) => {
  const o = dbtcloudProvider.operations.find((o) => o.name === name);
  assert.ok(o);
  return o;
};
const response = (v: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(v)]),
});
const envelope = (data: unknown, list = false) => ({
  status: { code: 200, is_success: true, user_message: "ok", developer_message: "ok" },
  data,
  ...(list
    ? { extra: { pagination: { count: (data as unknown[]).length, total_count: 1000 } } }
    : {}),
});
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(name.includes("discovery") ? discoveryOptions : options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(v);
      },
    },
  });
}
test("dbt uses separate exact Admin and Discovery definitions with sealed Token authorization", () => {
  new Extensions({ providerPackages: [dbtcloudProvider] });
  for (const id of ["dbt-cloud", "dbt-cloud-discovery"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.equal(t.definition.apiHosts.length, 1);
    assert.ok(t.definition.apiHosts[0].endsWith(".invalid"));
    const r = { target: "/", headers: [] as [string, string][] };
    placeCredential(r, t.definition.credentialPlacement, {
      input: { kind: "token", value: "synthetic" },
    });
    assert.deepEqual(r.headers, [["Authorization", "Token synthetic"]]);
  }
  assert.equal(dbtcloudProvider.operations.length, 8);
  assert.ok(dbtcloudProvider.operations.every((o) => !o.name.includes("trigger")));
  for (const bad of [
    "https://account.example/path",
    "https://a.example?x=1",
    "https://user@a.example",
    "http://a.example",
  ]) {
    assert.equal(
      op("dbt-cloud.jobs.list").options.safeParse({ ...options, apiOrigin: bad }).success,
      false,
    );
  }
});
test("dbt reporting normal path captures official v2/v3 paths, paging and strips privileged extras", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const jobs = await invoke(
    "dbt-cloud.jobs.list",
    { projectId: 9, environmentId: 10, offset: 50 },
    envelope([{ id: 1, name: "Daily", execute_steps: ["sensitive command"] }], true),
    capture,
  );
  assert.deepEqual((jobs as { data: unknown }).data, [{ id: 1, name: "Daily" }]);
  await invoke("dbt-cloud.jobs.get", { jobId: 1 }, envelope({ id: 1, name: "Daily" }), capture);
  await invoke(
    "dbt-cloud.runs.list",
    { jobId: 1 },
    envelope([{ id: 2, status: 3 }], true),
    capture,
  );
  const run = await invoke(
    "dbt-cloud.runs.get",
    { runId: 2 },
    envelope({
      id: 2,
      status: 20,
      is_complete: true,
      is_error: true,
      artifact_s3_path: "https://signed.invalid",
      run_steps: [{ logs: "private" }],
    }),
    capture,
  );
  assert.deepEqual((run as { data: unknown }).data, {
    id: 2,
    status: 20,
    is_complete: true,
    is_error: true,
  });
  await invoke(
    "dbt-cloud.environments.list",
    { projectId: 9 },
    envelope([{ id: 10, name: "Production", credentials: { secret: "private" } }], true),
    capture,
  );
  await invoke(
    "dbt-cloud.artifacts.list",
    { runId: 2 },
    envelope(["manifest.json", "run_results.json"]),
    capture,
  );
  assert.equal(requests.length, 6);
  assert.ok(requests.every((r) => r.host === options.apiOrigin && r.method === "GET"));
  assert.equal(
    requests[0]!.path,
    "/api/v2/accounts/123/jobs/?limit=50&offset=50&order_by=id&project_id=9&environment_id=10",
  );
  assert.ok(requests[2]!.path.includes("job_definition_id=1"));
  assert.equal(
    requests[4]!.path,
    "/api/v3/accounts/123/projects/9/environments/?limit=50&offset=0&order_by=id",
  );
  assert.equal(requests[5]!.path, "/api/v2/accounts/123/runs/2/artifacts/");
});
test("dbt manifest projection pages stable IDs without executable code or generated paths", async () => {
  let request: ProviderRequest | undefined;
  const v = {
    metadata: {
      dbt_schema_version: "https://schemas.getdbt.com/dbt/manifest/v12.json",
      dbt_version: "1.11",
      env: { secret: "private" },
    },
    nodes: {
      "model.z": {
        name: "z",
        resource_type: "model",
        compiled_code: "private SQL",
        depends_on: { nodes: ["model.a"] },
      },
      "model.a": { name: "a", resource_type: "model" },
    },
    sources: { "source.s": { name: "source" } },
  };
  const first = await invoke(
    "dbt-cloud.manifest.nodes",
    { runId: 2, step: 3, limit: 1 },
    v,
    (r) => {
      request = r;
    },
  );
  assert.equal(request?.path, "/api/v2/accounts/123/runs/2/artifacts/manifest.json?step=3");
  assert.deepEqual(first, {
    metadata: { dbt_schema_version: v.metadata.dbt_schema_version, dbt_version: "1.11" },
    totalNodes: 2,
    offset: 0,
    nextOffset: 1,
    nodes: [{ uniqueId: "model.a", name: "a", resourceType: "model", dependencies: [] }],
  });
  const last = await invoke("dbt-cloud.manifest.nodes", { runId: 2, limit: 1, offset: 1 }, v);
  assert.equal((last as { nextOffset: number | null }).nextOffset, null);
  assert.ok(!JSON.stringify(last).includes("private SQL"));
});
test("dbt manifest step discovery and validation use one-based steps with zero-based local offsets", async () => {
  const registry = new Extensions({ providerPackages: [dbtcloudProvider] });
  const contract = registry.operationContract("dbt-cloud", "dbt-cloud.manifest.nodes");
  const properties = contract?.input.properties as Record<
    string,
    { minimum?: number; default?: number }
  >;
  assert.equal(properties.step?.minimum, 1);
  assert.equal(properties.offset?.minimum, 0);
  assert.equal(properties.offset?.default, 0);
  const requests: ProviderRequest[] = [];
  const capture = (request: ProviderRequest) => requests.push(request);
  const manifest = { metadata: {}, nodes: {} };
  for (const step of [0, -1]) {
    await assert.rejects(invoke("dbt-cloud.manifest.nodes", { runId: 2, step }, manifest, capture));
    assert.equal(requests.length, 0);
  }
  for (const input of [
    { runId: 2, step: 1, offset: 0 },
    { runId: 2, offset: 0 },
  ]) {
    const result = await invoke("dbt-cloud.manifest.nodes", input, manifest, capture);
    assert.equal((result as { offset: number }).offset, 0);
  }
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      "/api/v2/accounts/123/runs/2/artifacts/manifest.json?step=1",
      "/api/v2/accounts/123/runs/2/artifacts/manifest.json",
    ],
  );
});
const models = {
  edges: [
    {
      node: {
        uniqueId: "model.project.orders",
        name: "orders",
        resourceType: "model",
        executionInfo: { lastRunId: 20, lastRunStatus: "error" },
        parents: [{ uniqueId: "source.project.orders", name: "orders", resourceType: "source" }],
      },
    },
  ],
  pageInfo: { startCursor: "start", endCursor: "opaque+/=", hasNextPage: true },
  totalCount: 5,
};
test("dbt Discovery binds environment, carries opaque cursor, preserves partial GraphQL data and error paths", async () => {
  let request: ProviderRequest | undefined;
  const result = await invoke(
    "dbt-cloud.discovery.models",
    { first: 10, after: "prior+/=" },
    {
      data: { environment: { applied: { models } } },
      errors: [
        {
          message: "private detail",
          path: ["environment", "applied", "models", 0],
          extensions: { code: "FORBIDDEN", secret: "private" },
        },
      ],
    },
    (r) => {
      request = r;
    },
  );
  assert.equal(request?.host, discoveryOptions.apiOrigin);
  assert.equal(request?.path, "/graphql");
  assert.equal(request?.method, "POST");
  const body = JSON.parse(String(request?.body));
  assert.deepEqual(body.variables, { environmentId: 456, first: 10, after: "prior+/=" });
  assert.ok(body.query.includes("parents { uniqueId name resourceType }"));
  assert.equal((result as { outcome: string }).outcome, "partial");
  assert.ok(!JSON.stringify(result).includes("private"));
  const unavailable = await invoke(
    "dbt-cloud.discovery.models",
    {},
    { data: { environment: null } },
  );
  assert.equal((unavailable as { outcome: string }).outcome, "unavailable");
  const error = await invoke(
    "dbt-cloud.discovery.models",
    {},
    { errors: [{ message: "upstream", extensions: { code: "FORBIDDEN" } }] },
  );
  assert.equal((error as { outcome: string }).outcome, "error");
  await assert.rejects(
    invoke(
      "dbt-cloud.discovery.models",
      {},
      {
        data: {
          environment: {
            applied: { models: { ...models, pageInfo: { hasNextPage: true, endCursor: null } } },
          },
        },
      },
    ),
    { code: "provider-invalid-response" },
  );
});
test("dbt logical failures, malformed JSON envelopes and HTTP429 never become success or retry", async () => {
  await assert.rejects(
    invoke(
      "dbt-cloud.jobs.list",
      {},
      {
        status: { is_success: false },
        data: [],
        extra: { pagination: { count: 0, total_count: 0 } },
      },
    ),
    { code: "dbt-api-error" },
  );
  await assert.rejects(invoke("dbt-cloud.jobs.list", {}, { data: [] }), {
    code: "provider-invalid-response",
  });
  const o = op("dbt-cloud.runs.get");
  let calls = 0;
  await assert.rejects(
    o.run({
      input: { runId: 1 },
      options,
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
