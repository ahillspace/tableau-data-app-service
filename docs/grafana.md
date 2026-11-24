# Grafana dashboard and datasource reporting

The `grafana` package provides six read operations against one exact Grafana instance.
It inventories dashboards, top-level panel identities, folders and datasource identities without querying datasources, rendering dashboards, exporting reports or creating share links.
It uses stable dashboard/folder `v1` APIs and explicitly named legacy datasource routes.
The provider never silently falls back between API generations or schemas.

## Instance authentication and authority

Replace `https://grafana.invalid` with the exact HTTPS Grafana instance base URL before saving the template.
If Grafana is served under a subpath, include that configured subpath in both the definition's API base and `options.apiBase`, such as `https://YOUR_INSTANCE/monitoring`.
Keep the same value in every binding.
The native router enforces that configured exact base; public host syntax in a binding does not authorize a second destination.
There is no wildcard host or redirect following.
Private deployments require separately approved routing.

Seal a Grafana **instance service account token**, sent as `Authorization: Bearer TOKEN`.
Do not use a Grafana Cloud access-policy/stack-management token as a substitute or assume that Grafana's management API and instance API share authority.
The official [authentication reference](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/authentication/) requires service account tokens for Grafana Cloud instance APIs and also supports them for OSS.
The preset defaults to shared ownership for an operator-configured audience.
All viewers then use that service account's actual organization and permissions, not their own Grafana identities.
Personal ownership can isolate separately installed tokens but does not turn a service account token into user OAuth.
No OAuth exchange, browser cookie reuse, token refresh or token creation is implemented.
Rotate an expired or revoked static token through normal credential setup.

Grant only the reads needed by attached operations.
The current method documentation identifies `dashboards:read`, `folders:read` and `datasources:read`, with applicable dashboard/folder/datasource scopes in Enterprise/Cloud RBAC.
These are upstream RBAC actions/scopes, not OAuth scopes to insert into the template's empty `scopes` array.
Resource/folder permissions and token organization still constrain results.
The provider sends no arbitrary `X-Grafana-Org-Id` override, grants no role and changes no organization.

## API generations and namespaces

The current [API migration guide](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/apis-migration/) states that new APIs are available in Grafana 12 and later and legacy `/api` endpoints are deprecated starting in Grafana 13.
Legacy routes remain available for now, and not every legacy capability has an exact replacement.
The named dashboard and folder operations specifically require their stable `v1` resources; availability follows the installed release and enabled APIs.
They do not accept alpha/beta/v2 envelopes as an interchangeable schema.
For exact deployed contracts, consult that instance's Swagger/OpenAPI rather than assuming every latest-doc example matches an older release.

Dashboard/folder bindings require a fixed `options.namespace`:

| Deployment | Namespace |
| --- | --- |
| OSS/on-prem organization 1 | `default` |
| Additional OSS/on-prem organization | `org-ORG_ID` |
| Grafana Cloud instance | `stacks-STACK_ID` |

Use the actual namespace from the instance's Swagger or Cloud stack details.
The [API structure guide](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/apis/) documents these formats and distinguishes `metadata.name` from internal `metadata.uid`.
Named input `uid` means the Grafana resource identity carried in **`metadata.name`** and used in the URL, not internal `metadata.uid`.
The provider fixes the namespace in binding options and rejects a returned different namespace or API version.
A guessed namespace does not grant access.
Datasource operations use their token's current organization and do not take a namespace because their legacy route has none.

## Six operations

| Operation | Request |
| --- | --- |
| `grafana.dashboards.list` | GET `/apis/dashboard.grafana.app/v1/namespaces/{namespace}/dashboards` |
| `grafana.dashboards.get` | GET the same collection plus `/{metadata.name}` |
| `grafana.folders.list` | GET `/apis/folder.grafana.app/v1/namespaces/{namespace}/folders` |
| `grafana.folders.get` | GET the same collection plus `/{metadata.name}` |
| `grafana.datasources.list` | GET legacy `/api/datasources` |
| `grafana.datasources.get` | GET legacy `/api/datasources/uid/{uid}` |

Dashboard output keeps resource identity/version metadata, title, tags, schema/version numbers and top-level panel IDs/titles/types.
It omits raw queries/targets, plugin configuration, templating values, links, arbitrary annotations and internal metadata UID.
Nested row panels are not recursively expanded by this compact reporting projection.
This is an inventory, not a complete dashboard JSON export or render model.
Folder output retains identity/version metadata and title.
Datasource output retains UID, name, plugin type, optional numeric ID/access mode/default/read-only flags.
It excludes URL, username, database, passwords, `jsonData`, `secureJsonData`, `secureJsonFields` and logo/preview URLs.
These projections avoid forwarding structural credential/URL fields; ordinary user-authored titles/names remain user-authored text and should be rendered as text.

See the official [dashboard](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/dashboard/), [folder](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/folder/) and [legacy datasource](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/data_source/) references.
Datasource listing currently has no pagination and a documented default maximum of 5,000, configurable by the server.
An empty/short datasource array is not proof that every configured datasource was visible or that a server-side cap was not reached.
The operation does not invent a datasource cursor or raise that server cap.

## Paged inventory recipe

Attach the dashboard operations with `options: { apiBase: "https://YOUR_INSTANCE", namespace: "stacks-123" }` for the actual instance and namespace.
Then use the existing Service SDK:

```ts
const page = await service.capability<{
  metadata?: { continue?: string };
  items: { metadata: { name: string }; spec: { title: string } }[];
}>("grafana-instance", "grafana.dashboards.list", { limit: 50 });
for (const item of page.items) renderTitle(item.spec.title);
if (page.metadata?.continue) {
  const next = await service.capability("grafana-instance", "grafana.dashboards.list", {
    limit: 50, continue: page.metadata.continue,
  });
  renderInventory(next);
}
```

List input limits are locally bounded to 1-100, default 50.
Pass the exact opaque `metadata.continue` token to the same resource, namespace, instance and limit.
Stop when the token is absent or empty.
The token is a query value, never a destination URL; the provider constructs the same fixed endpoint for every request.
It does not follow a resource URL or use a token to change namespace/organization.
Applications should treat a failed page as an incomplete inventory and restart or recover according to the deployed Grafana API's cursor behavior.

## Native alternatives and failures

Use native `service.fetch` for an explicitly allowed API whose full schema or special transport is needed.
Stable dashboard `v1` uses the classic `panels` schema; stable `v2` uses a different dashboard model and needs a separate contract.
Older Grafana releases may require legacy dashboard routes, but this package reports unsupported/HTTP errors rather than silently weakening its version contract.
Datasource querying through `/api/ds/query`, plugin resource/proxy calls, health probes, rendering, report schedules and share-token creation can invoke other systems or expose additional data and are not installed as named reads here.
No datasource URL returned by Grafana is trusted as an upstream credential destination.

HTTP authorization failures, 429, malformed JSON, oversized decoded JSON and invalid resource envelopes become normalized provider errors.
Each invocation makes one upstream request with no automatic retry or legacy fallback.
The service's bounded JSON decoder limits response size; a page row limit does not bound each dashboard's full upstream JSON size.
Named projection occurs after that bounded decode.

## Verification

Five synthetic tests capture all six request paths, Bearer placement, subpath preservation and opaque continuation encoding.
They exercise structural secret/URL projection, stable-version and namespace mismatch, strict identifiers, malformed envelopes and one-call HTTP403/429 behavior.
No private Grafana instance, token, datasource, dashboard or report was accessed or modified.
These checks do not establish a deployed instance's release, enabled APIs, RBAC grants, completeness under server caps or a rendered dashboard's appearance.
