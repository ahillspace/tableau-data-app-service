import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { grafanaProvider } from "../src/extensions/grafana/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { apiBase: "https://grafana.example/monitoring", namespace: "stacks-123" };
const op = (name: string) => {
  const o = grafanaProvider.operations.find((o) => o.name === name);
  assert.ok(o);
  return o;
};
const dashboard = {
  kind: "Dashboard",
  apiVersion: "dashboard.grafana.app/v1",
  metadata: {
    name: "sales",
    namespace: "stacks-123",
    resourceVersion: "42",
    uid: "internal-not-path",
    annotations: { secret: "private" },
  },
  spec: {
    title: "Sales",
    tags: ["report"],
    panels: [
      {
        id: 1,
        title: "Revenue",
        type: "timeseries",
        targets: [{ rawSql: "private SQL" }],
        links: [{ url: "https://private.invalid" }],
      },
    ],
    links: [{ url: "https://private.invalid" }],
    templating: { secret: "private" },
  },
};
const folder = {
  kind: "Folder",
  apiVersion: "folder.grafana.app/v1",
  metadata: { name: "finance", namespace: "stacks-123" },
  spec: { title: "Finance", description: "private" },
};
const response = (v: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(v)]),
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
    options: o.options.parse(name.includes("datasources") ? { apiBase: options.apiBase } : options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(v);
      },
    },
  });
}
test("Grafana instance service token stays sealed and modern namespace is explicit", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/grafana.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  new Extensions({ providerPackages: [grafanaProvider] });
  const r = { target: "/", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture" },
  });
  assert.deepEqual(r.headers, [["authorization", "Bearer fixture"]]);
  for (const namespace of ["default", "org-2", "stacks-123"])
    assert.ok(op("grafana.dashboards.list").options.safeParse({ ...options, namespace }).success);
  for (const namespace of ["../other", "all", "stacks-0"])
    assert.equal(
      op("grafana.dashboards.list").options.safeParse({ ...options, namespace }).success,
      false,
    );
  assert.equal(
    op("grafana.dashboards.get").input.safeParse({ uid: "../../datasources" }).success,
    false,
  );
  assert.equal(
    op("grafana.dashboards.list").options.safeParse({
      ...options,
      apiBase: "https://user@elsewhere.example",
    }).success,
    false,
  );
});
test("Grafana v1 dashboard/folder paths use metadata.name and opaque bounded continuation", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const list = await invoke(
    "grafana.dashboards.list",
    { limit: 20, continue: "opaque+/=" },
    {
      kind: "DashboardList",
      apiVersion: "dashboard.grafana.app/v1",
      metadata: { continue: "next+/=" },
      items: [dashboard],
    },
    capture,
  );
  await invoke("grafana.dashboards.get", { uid: "sales" }, dashboard, capture);
  await invoke(
    "grafana.folders.list",
    {},
    { kind: "FolderList", apiVersion: "folder.grafana.app/v1", metadata: {}, items: [folder] },
    capture,
  );
  await invoke("grafana.folders.get", { uid: "finance" }, folder, capture);
  assert.ok(requests.every((r) => r.host === options.apiBase && r.method === "GET"));
  assert.equal(
    requests[0]!.path,
    "/apis/dashboard.grafana.app/v1/namespaces/stacks-123/dashboards?limit=20&continue=opaque%2B%2F%3D",
  );
  assert.equal(
    requests[1]!.path,
    "/apis/dashboard.grafana.app/v1/namespaces/stacks-123/dashboards/sales",
  );
  assert.equal(
    requests[3]!.path,
    "/apis/folder.grafana.app/v1/namespaces/stacks-123/folders/finance",
  );
  assert.ok(!JSON.stringify(list).includes("private"));
  assert.ok(!JSON.stringify(list).includes("internal-not-path"));
  assert.equal((list as { metadata: { continue: string } }).metadata.continue, "next+/=");
});
test("Grafana legacy datasource routes return useful inventory without secrets, URLs or arbitrary JSON", async () => {
  const data = {
    id: 1,
    uid: "metrics",
    name: "Metrics",
    type: "prometheus",
    access: "proxy",
    isDefault: true,
    url: "https://private.invalid",
    user: "private",
    password: "private",
    secureJsonData: { token: "private" },
    secureJsonFields: { token: true },
    jsonData: { url: "private" },
    typeLogoUrl: "https://private.invalid",
  };
  const requests: ProviderRequest[] = [];
  const list = await invoke("grafana.datasources.list", {}, [data], (r) => requests.push(r));
  const item = await invoke("grafana.datasources.get", { uid: "metrics" }, data, (r) =>
    requests.push(r),
  );
  assert.deepEqual(list, [
    {
      id: 1,
      uid: "metrics",
      name: "Metrics",
      type: "prometheus",
      access: "proxy",
      isDefault: true,
    },
  ]);
  assert.ok(!JSON.stringify(item).includes("private"));
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/api/datasources", "/api/datasources/uid/metrics"],
  );
});
test("Grafana mismatched schemas/namespaces and invalid envelopes fail instead of silently falling back", async () => {
  await assert.rejects(
    invoke(
      "grafana.dashboards.get",
      { uid: "sales" },
      { ...dashboard, apiVersion: "dashboard.grafana.app/v2" },
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    invoke(
      "grafana.dashboards.get",
      { uid: "sales" },
      { ...dashboard, metadata: { ...dashboard.metadata, namespace: "stacks-999" } },
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(invoke("grafana.dashboards.list", {}, { items: [] }), {
    code: "provider-invalid-response",
  });
});
test("Grafana HTTP403/429 produce one request with no retry, legacy fallback or empty success", async () => {
  for (const status of [403, 429]) {
    let calls = 0;
    const o = op("grafana.dashboards.list");
    await assert.rejects(
      o.run({
        input: o.input.parse({}),
        options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ message: "private upstream" }, status);
          },
        },
      }),
      { code: status === 429 ? "provider-rate-limited" : "provider-http-error" },
    );
    assert.equal(calls, 1);
  }
});
