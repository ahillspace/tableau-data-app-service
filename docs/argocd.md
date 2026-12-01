# Argo CD application health reporting

`argocdProvider` exposes argocd.applications.list and argocd.applications.get.
Use `argocd-api-token` after replacing its reserved `https://tenant.invalid/api/v1` destination with one exact trusted HTTPS Argo CD server API base.
Bind identical apiBase, one project and one appNamespace in operation settings.
Reverse-proxy prefixes are supported before `/api/v1`, while wildcard hosts, URL credentials, query strings and fragments are rejected.
Private installations still need the service's configured destination/network policy.

Supply a valid project-role or local-user API token under the installation's policy, stored by the connection engine and sent as bearer Authorization.
The template does not call the session endpoint, store a password, issue a token or pretend to authenticate an SSO user through local password login.
Current Argo CD documentation distinguishes local password sessions, API-only accounts, project tokens and SSO flows.
See [API authorization](https://argo-cd.readthedocs.io/en/stable/developer-guide/api-docs/).
Use a role limited to applications get in the selected project, without sync/update/delete/override/action/log/exec rights.
See [application RBAC](https://argo-cd.readthedocs.io/en/stable/operator-manual/rbac/).

Optional applicationNames settings narrow both list and single-app reads to exact names.
Without that list, the named operations report applications within the fixed project and application-resource namespace.
The appNamespace is the namespace of the Argo CD Application object, which may differ from the application's destination namespace.
This is not a grant to read Kubernetes resources in that destination.
The project query parameter also preserves the API's distinction between missing applications and applications outside the chosen project.

Requests use GET `/applications` or `/applications/{name}` with fixed project/appNamespace filters.
No refresh parameter is sent, so reading metadata does not explicitly force reconciliation or a hard refresh.
Responses are checked against project, namespace and configured application names before returning them.
The current official [Swagger contract](https://github.com/argoproj/argo-cd/blob/stable/assets/swagger.json) documents appNamespace and the optional names list filter; verify compatibility with an older installed server's `/swagger-ui` before enabling these settings.
A server ignoring an unsupported filter cannot silently expose an outside-context application because the response check fails closed.

Each result projects application name/namespace/creation/resource version, project, destination name/namespace, health status, sync status/revision, observed/reconciled timestamps and current operation phase/timestamps/retry count.
Spec source configuration, repositories, Helm values/parameters, manifests, annotations, health/operation messages, resource trees, logs, secrets and live Kubernetes content are omitted.
The remote API still returns the underlying application object before local projection; a token with narrower server RBAC remains the primary authority boundary.
No source or destination URL is fetched, and no external recipient is contacted.

Health/sync/operation statuses are independent provider fields, not a guessed combined deployment outcome.
Missing status remains absent, and an empty application list is not labeled healthy.
Metadata can be stale until the controller reconciles; this package does not claim immediate live-cluster verification.
A resourceVersion is a provider observation marker, not a snapshot cursor for a later unrelated request.

Argo CD's documented application list does not expose a standard page-size/continuation contract in this Swagger version.
The named operation therefore reads one bounded response and rejects more than 100 applications or 8 MiB rather than silently truncating or inventing a cursor.
For larger installations, configure applicationNames subsets or separate fixed project/namespace operations.
No automatic polling, continuation or retries occur.
HTTP 403/404, 429 and malformed/mismatched responses fail through safe bounded errors without returning provider text that could contain deployment details.

No sync, rollback, refresh, delete, resource action, manifest download, terminal or cluster/credential administration is exposed by the named operations.
The definition audience can make native requests at the configured Argo CD API base using all rights of the token, including actions its role permits.
Scope the token’s Argo CD RBAC to the intended applications and verbs and limit the audience to sites trusted with those rights.

`test/argocd.test.ts` has four synthetic registered-template tests covering both routes, fixed filters, safe sync/health projection, empty results, mismatches, input limits and failures.
No live Argo CD server, Kubernetes namespace, token or deployment action was accessed.
