# Kubernetes namespace reporting

The `kubernetes` package reads one operator-bound namespace from one exact HTTPS Kubernetes API origin.
Use the `kubernetes` preset, replace its inert example API host with the actual cluster origin, and bind every installed operation with `{"origin":"https://cluster.example.invalid:6443","namespace":"reporting"}` adapted to that same allowed origin.
Callers cannot select a cluster, namespace, arbitrary resource, subresource or URL.

Supply a dedicated service-account token through sealed static Bearer credential custody.
Modern Kubernetes uses time-limited TokenRequest tokens; obtain and renew these through the cluster's existing authorized credential process and replace the saved TDAS credential before expiry.
This package does not call TokenRequest, read local kubeconfig or service-account files, mint tokens, refresh tokens, or use a cloud provider's cluster-admin credentials.
The token audience must be accepted by the API server.
Kubernetes 401 means authentication failed or expired; 403 means RBAC denied access and is not treated as a retryable rate limit.

Grant only `get,list` on core `pods` and apps-group `deployments,replicasets` through a Role/RoleBinding in the chosen namespace.
The optional `kubernetes.namespace.get` needs a separate cluster-scoped `get` grant on the single Namespace resource name; omit this operation rather than grant namespace inventory if it is unnecessary.
No access to Secrets, ConfigMaps, events, nodes, service-account credentials, logs, exec, attach, proxy, mutation or watch is needed.
Use a trusted TLS certificate chain supported by the installation; there is no insecure TLS option or automatic custom-CA import.
Private cluster endpoints additionally require the operator's existing explicit private-host/network controls and reachability; the preset leaves `privateHosts` false.

| Operation | Kubernetes route |
| --- | --- |
| `kubernetes.namespace.get` | `GET /api/v1/namespaces/{boundNamespace}` |
| `kubernetes.pods.list/get` | `GET /api/v1/namespaces/{boundNamespace}/pods[/{name}]` |
| `kubernetes.deployments.list/get` | `GET /apis/apps/v1/namespaces/{boundNamespace}/deployments[/{name}]` |
| `kubernetes.replica-sets.list/get` | `GET /apis/apps/v1/namespaces/{boundNamespace}/replicasets[/{name}]` |

Lists return one native page with a caller-selected limit of 1-500 (default 100), `metadata.resourceVersion`, optional `metadata.continue` and `remainingItemCount`.
Pass the opaque nonempty continuation token to the same operation with the same bound namespace and unchanged query.
Only an absent or empty continuation means the list is complete; an empty page may still carry continuation.
A repeated continuation fails explicitly.
Kubernetes can expire continuation tokens with HTTP 410; start a new inventory if a consistent snapshot is required, rather than silently mixing a new snapshot into an old one.
There is no auto-pagination, restart, watch or list aggregation.

Outputs preserve name, UID, opaque resource version, generation, lifecycle timestamps and owner references.
Pods expose phase, condition type/status/reason, restart/readiness state and projected container requests/limits.
Terminated ordinary and init containers retain native null start/finish timestamps when Kubernetes has no recorded time.
Omitted timestamps remain absent.
Deployments and ReplicaSets expose desired and observed replica availability, observed generation, conditions and projected container resource templates.
Compare generation with observedGeneration before interpreting rollout availability; missing counts are not normalized to zero.
The projections exclude annotations, labels, environment values, commands/arguments, images, mounted volumes, addresses, secret references, raw termination/condition messages and managed fields.
The package does not expose metrics-server usage or calculate scheduler-effective totals.

Resource quantities remain exact native strings, keyed by resource name.
CPU `250m` means 0.25 CPU, while memory `128Mi` uses binary units and `1G` uses decimal units; extended resources have their own meanings.
Do not parse every quantity as bytes, strip suffixes, or sum container and init-container requests blindly.
Pod overhead, init-container ordering/restart policy and optional pod-level resource budgets affect effective resource accounting.
These are requested limits and availability observations, not measured utilization or a guarantee that an application is healthy.

The shared reader bounds JSON to 8 MiB and propagates safe HTTP 429 `Retry-After` seconds without replay.
Permission/expiry/malformed/oversized responses fail without returning raw Kubernetes error messages.
Tests cover discovery, fixed namespace paths, native quantities, secret-bearing fixture projection, continuations, owner/replica data and error behavior.
No live cluster was contacted.

Sources: [API concepts and consistent pagination](https://kubernetes.io/docs/reference/using-api/api-concepts/), [Pod API](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/pod-v1/), [Deployment API](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/deployment-v1/), [ReplicaSet API](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/replica-set-v1/), [service-account lifecycle](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/), and [resource quantities and accounting](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/).
