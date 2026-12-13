import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/kubernetes.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { kubernetesProvider } from "../src/extensions/kubernetes/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const options = { origin: "https://cluster.example.invalid:6443", namespace: "reporting" };
const metadata = {
  name: "reporting",
  namespace: "reporting",
  uid: "uid-1",
  resourceVersion: "90071992547409931234",
  annotations: { secret: "secret" },
  ownerReferences: [
    {
      apiVersion: "apps/v1",
      kind: "ReplicaSet",
      name: "reporting-rs",
      uid: "uid-rs",
      controller: true,
    },
  ],
};
const resources = {
  requests: { cpu: "250m", memory: "128Mi", "example.com/gpu": "1" },
  limits: { cpu: "1", memory: "1G" },
};
const pod = {
  apiVersion: "v1",
  kind: "Pod",
  metadata,
  spec: {
    containers: [
      {
        name: "report",
        resources,
        command: ["secret"],
        env: [{ name: "PASSWORD", value: "secret" }],
      },
    ],
    volumes: [{ secret: { secretName: "secret" } }],
  },
  status: {
    phase: "Running",
    conditions: [{ type: "Ready", status: "True", message: "secret" }],
    containerStatuses: [
      {
        name: "report",
        ready: true,
        restartCount: 2,
        state: { running: { startedAt: "2026-11-24T00:00:00Z" } },
        containerID: "secret",
      },
    ],
  },
};
const op = (name: string) =>
  kubernetesProvider.operations.find((o) => o.name === `kubernetes.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  status = 200,
  headers: [string, string][] = [],
  captures: ProviderRequest[] = [],
) {
  const operation = op(name);
  let calls = 0;
  try {
    const result = await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
    return z.json().parse(operation.output.parse(result));
  } finally {
    assert.equal(calls, 1);
  }
}
test("Kubernetes template and seven read contracts are discoverable with bound origin and namespace", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [kubernetesProvider] });
  assert.equal(kubernetesProvider.operations.length, 7);
  for (const operation of kubernetesProvider.operations) {
    operation.input.parse(operation.example);
    operation.options.parse(options);
    assert.deepEqual(operation.requirements?.credentialPlacements, ["bearer"]);
    assert.equal(
      operation.input.safeParse({ ...(operation.example as object), namespace: "other" }).success,
      false,
    );
    for (const origin of [
      "http://cluster.invalid",
      "https://user:secret@cluster.invalid",
      "https://cluster.invalid/api",
      "https://cluster.invalid/",
    ])
      assert.equal(operation.options.safeParse({ ...options, origin }).success, false);
  }
});
test("pod projection preserves quantities and stable identities without commands, env, annotations or messages", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "pods.get",
    { name: "reporting" },
    pod,
    200,
    [],
    captures,
  )) as typeof pod;
  assert.deepEqual(result.spec.containers[0]?.resources, resources);
  assert.equal(result.metadata.resourceVersion, metadata.resourceVersion);
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(captures[0]?.host, options.origin);
  assert.equal(captures[0]?.path, "/api/v1/namespaces/reporting/pods/reporting");
  assert.equal(captures[0]?.method, "GET");
});
test("lists preserve native continuation and resource versions without following token URLs", async () => {
  const captures: ProviderRequest[] = [];
  const body = {
    apiVersion: "v1",
    kind: "PodList",
    metadata: { resourceVersion: "123", continue: "opaque+/=", remainingItemCount: 2 },
    items: [pod],
  };
  const result = (await run(
    "pods.list",
    { limit: 2, continue: "https://evil.invalid/?token=abc" },
    body,
    200,
    [],
    captures,
  )) as typeof body;
  assert.equal(result.metadata.continue, "opaque+/=");
  assert.equal(
    new URL(captures[0]!.path, options.origin).searchParams.get("continue"),
    "https://evil.invalid/?token=abc",
  );
  await assert.rejects(
    run(
      "pods.list",
      { continue: "same" },
      { ...body, metadata: { resourceVersion: "1", continue: "same" } },
    ),
  );
  await assert.rejects(
    run(
      "pods.list",
      {},
      { ...body, items: [{ ...pod, metadata: { ...metadata, namespace: "other" } }] },
    ),
  );
});
test("deployment and replica-set availability keep observed generation and resource template projections", async () => {
  for (const [resource, kind] of [
    ["deployments", "Deployment"],
    ["replica-sets", "ReplicaSet"],
  ]) {
    const body = {
      apiVersion: "apps/v1",
      kind,
      metadata,
      spec: { replicas: 3, template: { spec: pod.spec } },
      status: {
        observedGeneration: 7,
        replicas: 3,
        readyReplicas: 2,
        availableReplicas: 2,
        conditions: [
          {
            type: "Available",
            status: "False",
            reason: "MinimumReplicasUnavailable",
            message: "secret",
          },
        ],
      },
    };
    const result = (await run(`${resource}.get`, { name: "reporting" }, body)) as typeof body;
    assert.equal(result.status.readyReplicas, 2);
    assert.equal(result.status.observedGeneration, 7);
    assert.ok(!JSON.stringify(result).includes("secret"));
    await run(
      `${resource}.list`,
      {},
      {
        apiVersion: "apps/v1",
        kind: `${kind}List`,
        metadata: { resourceVersion: "1" },
        items: [body],
      },
    );
  }
  await run(
    "namespace.get",
    {},
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { ...metadata, namespace: undefined },
      status: { phase: "Active" },
    },
  );
});
test("permission, expired continuation and throttles remain failures without raw messages or replay", async () => {
  for (const status of [401, 403, 410, 429])
    await assert.rejects(
      run("pods.list", {}, { message: "secret" }, status, [["retry-after", "5"]]),
      (error) =>
        error instanceof ServiceError &&
        !error.message.includes("secret") &&
        error.upstreamStatus === status &&
        (status !== 429 || error.retryAfterSeconds === 5),
    );
});

test("typed Kubernetes collections supply missing item type metadata while details remain strict", async () => {
  for (const [resource, kind, apiVersion] of [
    ["pods", "Pod", "v1"],
    ["deployments", "Deployment", "apps/v1"],
    ["replica-sets", "ReplicaSet", "apps/v1"],
  ]) {
    const bare = {
      metadata,
      spec: resource === "pods" ? pod.spec : { template: { spec: pod.spec } },
    };
    const page = {
      apiVersion,
      kind: `${kind}List`,
      metadata: { resourceVersion: "1", continue: "next" },
      items: [bare],
    };
    const result = (await run(`${resource}.list`, {}, page)) as {
      items: { apiVersion: string; kind: string }[];
      metadata: { continue: string };
    };
    assert.equal(result.items[0]?.apiVersion, apiVersion);
    assert.equal(result.items[0]?.kind, kind);
    assert.equal(result.metadata.continue, "next");
    assert.ok(!JSON.stringify(result).includes("secret"));
    await assert.rejects(run(`${resource}.get`, { name: "reporting" }, bare), {
      code: "kubernetes-invalid-response",
    });
    for (const invalid of [
      { ...bare, kind: "Wrong" },
      { ...bare, apiVersion: "wrong/v1" },
      { ...bare, kind: null },
      { ...bare, metadata: { ...metadata, namespace: "other" } },
    ]) {
      await assert.rejects(run(`${resource}.list`, {}, { ...page, items: [invalid] }), {
        code: "kubernetes-invalid-response",
      });
    }
  }
});

test("Pod detail and list retain an unset native condition probe time", async () => {
  for (const probe of [{ lastProbeTime: null }, {}, { lastProbeTime: "2026-11-24T00:00:00Z" }]) {
    const condition = { type: "Ready", status: "True", ...probe };
    const body = { ...pod, status: { ...pod.status, conditions: [condition] } };
    const detail = (await run("pods.get", { name: "reporting" }, body)) as {
      status: { conditions: unknown[] };
    };
    assert.deepEqual(detail.status.conditions, [condition]);
    const list = (await run(
      "pods.list",
      {},
      { apiVersion: "v1", kind: "PodList", metadata: { resourceVersion: "1" }, items: [body] },
    )) as { items: { status: { conditions: unknown[] } }[] };
    assert.deepEqual(list.items[0]?.status.conditions, [condition]);
  }
  await assert.rejects(
    run(
      "pods.get",
      { name: "reporting" },
      { ...pod, status: { conditions: [{ type: "Ready", status: "True", lastProbeTime: 123 }] } },
    ),
    { code: "kubernetes-invalid-response" },
  );
});

test("Pod detail and inventory retain null terminated-container times for ordinary and init containers", async () => {
  for (const collection of ["containerStatuses", "initContainerStatuses"]) {
    for (const start of [{ startedAt: null }, {}, { startedAt: "2026-11-24T00:00:00Z" }]) {
      for (const finish of [{ finishedAt: null }, {}, { finishedAt: "2026-11-24T00:01:00Z" }]) {
        const terminated = { exitCode: 137, reason: "ContainerStatusUnknown", ...start, ...finish };
        const status = {
          name: "report",
          ready: false,
          restartCount: 2,
          state: { terminated: { ...terminated, message: "secret", containerID: "secret" } },
        };
        const body = { ...pod, status: { ...pod.status, [collection]: [status] } };
        const expected = { ...status, state: { terminated } };
        const detail = (await run("pods.get", { name: "reporting" }, body)) as {
          status: Record<string, unknown[]>;
        };
        assert.deepEqual(detail.status[collection], [expected]);
        const list = (await run(
          "pods.list",
          {},
          {
            apiVersion: "v1",
            kind: "PodList",
            metadata: { resourceVersion: "1", continue: "next" },
            items: [body, pod],
          },
        )) as { metadata: { continue: string }; items: { status: Record<string, unknown[]> }[] };
        assert.equal(list.items.length, 2);
        assert.equal(list.metadata.continue, "next");
        assert.deepEqual(list.items[0]?.status[collection], [expected]);
        assert.deepEqual(list.items[1]?.status.containerStatuses, [
          {
            name: "report",
            ready: true,
            restartCount: 2,
            state: pod.status.containerStatuses[0]!.state,
          },
        ]);
        assert.ok(!JSON.stringify({ detail, list }).includes("secret"));
      }
    }
    for (const invalid of [{ startedAt: 123 }, { finishedAt: 123 }]) {
      const body = {
        ...pod,
        status: {
          ...pod.status,
          [collection]: [
            {
              name: "report",
              ready: false,
              restartCount: 2,
              state: { terminated: { exitCode: 137, ...invalid } },
            },
          ],
        },
      };
      await assert.rejects(run("pods.get", { name: "reporting" }, body), {
        code: "kubernetes-invalid-response",
      });
      await assert.rejects(
        run(
          "pods.list",
          {},
          {
            apiVersion: "v1",
            kind: "PodList",
            metadata: { resourceVersion: "1" },
            items: [body, pod],
          },
        ),
        { code: "kubernetes-invalid-response" },
      );
    }
  }
});
