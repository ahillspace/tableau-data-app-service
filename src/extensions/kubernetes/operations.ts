import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const name = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
const namespace = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const origin = z.url({ abort: true }).refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value && !url.username && !url.password;
}, "Use one exact HTTPS cluster origin without a path");
const options = z.strictObject({ origin, namespace });
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().optional();
const metadata = z.object({
  name,
  namespace: namespace.optional(),
  uid: z.string(),
  resourceVersion: z.string(),
  generation: count.optional(),
  creationTimestamp: timestamp,
  deletionTimestamp: timestamp,
  ownerReferences: z
    .array(
      z.object({
        apiVersion: z.string(),
        kind: z.string(),
        name,
        uid: z.string(),
        controller: z.boolean().optional(),
        blockOwnerDeletion: z.boolean().optional(),
      }),
    )
    .optional(),
});
// Quantities stay native strings: CPU, decimal SI, binary SI and extended resources are not interchangeable.
const quantities = z.record(z.string(), z.string().min(1).max(128));
const resources = z.object({ requests: quantities.optional(), limits: quantities.optional() });
const container = z.object({
  name: z.string(),
  resources: resources.optional(),
  restartPolicy: z.string().optional(),
});
const condition = z.object({
  type: z.string(),
  status: z.enum(["True", "False", "Unknown"]),
  reason: z.string().optional(),
  lastTransitionTime: timestamp,
  lastProbeTime: timestamp.nullable(),
  lastUpdateTime: timestamp,
});
const statusContainer = z.object({
  name: z.string(),
  ready: z.boolean(),
  started: z.boolean().optional(),
  restartCount: count,
  state: z
    .object({
      waiting: z.object({ reason: z.string().optional() }).optional(),
      running: z.object({ startedAt: timestamp }).optional(),
      terminated: z
        .object({
          exitCode: z.number().int(),
          signal: z.number().int().optional(),
          reason: z.string().optional(),
          startedAt: timestamp.nullable(),
          finishedAt: timestamp.nullable(),
        })
        .optional(),
    })
    .optional(),
});
const podSpec = z.object({
  containers: z.array(container),
  initContainers: z.array(container).optional(),
  overhead: quantities.optional(),
  resources: resources.optional(),
});
const pod = z.object({
  apiVersion: z.literal("v1"),
  kind: z.literal("Pod"),
  metadata,
  spec: podSpec,
  status: z
    .object({
      phase: z.string().optional(),
      reason: z.string().optional(),
      startTime: timestamp,
      conditions: z.array(condition).optional(),
      containerStatuses: z.array(statusContainer).optional(),
      initContainerStatuses: z.array(statusContainer).optional(),
      resize: z.string().optional(),
    })
    .optional(),
});
const template = z.object({ spec: podSpec });
const deployment = z.object({
  apiVersion: z.literal("apps/v1"),
  kind: z.literal("Deployment"),
  metadata,
  spec: z.object({
    replicas: count.optional(),
    paused: z.boolean().optional(),
    minReadySeconds: count.optional(),
    template,
  }),
  status: z
    .object({
      observedGeneration: count.optional(),
      replicas: count.optional(),
      updatedReplicas: count.optional(),
      readyReplicas: count.optional(),
      availableReplicas: count.optional(),
      unavailableReplicas: count.optional(),
      terminatingReplicas: count.optional(),
      conditions: z.array(condition).optional(),
      collisionCount: count.optional(),
    })
    .optional(),
});
const replicaSet = z.object({
  apiVersion: z.literal("apps/v1"),
  kind: z.literal("ReplicaSet"),
  metadata,
  spec: z.object({ replicas: count.optional(), minReadySeconds: count.optional(), template }),
  status: z
    .object({
      observedGeneration: count.optional(),
      replicas: count.optional(),
      fullyLabeledReplicas: count.optional(),
      readyReplicas: count.optional(),
      availableReplicas: count.optional(),
      terminatingReplicas: count.optional(),
      conditions: z.array(condition).optional(),
    })
    .optional(),
});
const namespaceRecord = z.object({
  apiVersion: z.literal("v1"),
  kind: z.literal("Namespace"),
  metadata,
  status: z
    .object({ phase: z.string().optional(), conditions: z.array(condition).optional() })
    .optional(),
});
const pageInput = z.strictObject({
  limit: z.number().int().min(1).max(500).default(100),
  continue: z.string().min(1).max(8192).optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "kubernetes-invalid-response",
    "Kubernetes returned unexpected reporting data",
    { upstream: "may-have-been-sent" },
  );
}
const errors = [
  "kubernetes-http-error",
  "kubernetes-rate-limited",
  "kubernetes-response-too-large",
  "kubernetes-invalid-response",
];
const requirements = {
  authentication: ["static"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const operations = (
  [
    ["pods", "/api/v1", "Pod", pod],
    ["deployments", "/apis/apps/v1", "Deployment", deployment],
    ["replica-sets", "/apis/apps/v1", "ReplicaSet", replicaSet],
  ] as const
).flatMap(([resource, prefix, kind, item]) => {
  const pathResource = resource === "replica-sets" ? "replicasets" : resource;
  const apiVersion = prefix === "/api/v1" ? "v1" : "apps/v1";
  const page = z.object({
    apiVersion: z.literal(apiVersion),
    kind: z.literal(`${kind}List`),
    metadata: z.object({
      resourceVersion: z.string(),
      continue: z.string().optional(),
      remainingItemCount: count.optional(),
    }),
    items: z.array(item).max(500),
  });
  const responsePage = page.extend({
    items: z
      .array(
        z.preprocess((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return value;
          return { apiVersion, kind, ...value };
        }, item),
      )
      .max(500),
  });
  return [
    defineOperation({
      name: `kubernetes.${resource}.list`,
      contractMajor: 1,
      description: `Read one bounded ${kind} inventory page in the operator-bound cluster and namespace. Resource quantities remain native strings.`,
      requirements,
      options,
      input: pageInput,
      output: page,
      example: { limit: 100 },
      errors,
      async run(context) {
        const query = new URLSearchParams({ limit: String(context.input.limit) });
        if (context.input.continue) query.set("continue", context.input.continue);
        const response = await context.upstream.request({
          host: context.options.origin,
          method: "GET",
          path: `${prefix}/namespaces/${context.options.namespace}/${pathResource}?${query}`,
          headers: [["accept", "application/json"]],
        });
        const parsed = responsePage.safeParse(await readProviderJson(response, "Kubernetes"));
        if (
          !parsed.success ||
          parsed.data.items.some(
            (entry) => entry.metadata.namespace !== context.options.namespace,
          ) ||
          (context.input.continue && parsed.data.metadata.continue === context.input.continue)
        )
          throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: `kubernetes.${resource}.get`,
      contractMajor: 1,
      description: `Read projected ${kind} availability, conditions, owners and resource requests/limits in the bound namespace.`,
      requirements,
      options,
      input: z.strictObject({ name }),
      output: item,
      example: { name: "reporting" },
      errors,
      async run(context) {
        const response = await context.upstream.request({
          host: context.options.origin,
          method: "GET",
          path: `${prefix}/namespaces/${context.options.namespace}/${pathResource}/${context.input.name}`,
          headers: [["accept", "application/json"]],
        });
        const parsed = item.safeParse(await readProviderJson(response, "Kubernetes"));
        if (
          !parsed.success ||
          parsed.data.metadata.namespace !== context.options.namespace ||
          parsed.data.metadata.name !== context.input.name
        )
          throw invalid();
        return parsed.data;
      },
    }),
  ];
});
export const kubernetesProvider: ProviderPackage = {
  id: "kubernetes",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "kubernetes.namespace.get",
      contractMajor: 1,
      description:
        "Read the operator-bound namespace identity, lifecycle and conditions; no cluster-wide namespace inventory.",
      requirements,
      options,
      input: z.strictObject({}),
      output: namespaceRecord,
      example: {},
      errors,
      async run(context) {
        const response = await context.upstream.request({
          host: context.options.origin,
          method: "GET",
          path: `/api/v1/namespaces/${context.options.namespace}`,
          headers: [["accept", "application/json"]],
        });
        const parsed = namespaceRecord.safeParse(await readProviderJson(response, "Kubernetes"));
        if (!parsed.success || parsed.data.metadata.name !== context.options.namespace)
          throw invalid();
        return parsed.data;
      },
    }),
    ...operations,
  ],
};
