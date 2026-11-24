# MuleSoft Anypoint Platform

This package reads Exchange asset metadata and US control-plane inventory through Anypoint Platform APIs.
It does not deploy applications, change API policies or administer credentials.
Custom APIs implemented by Mule apps use a separate definition for their data-plane destination and gateway credentials.

## Connected app setup

Create an Anypoint connected app that acts on its own behalf using client credentials.
Assign only the required product permissions for the intended business groups and environments.
Then create a definition from one of these templates, fill in its client ID and audience, and seal the client secret through the service's write-only secret setup.
Run the existing operator Connect action to establish machine authorization; token exchange remains lazy until first use.
Both templates use shared ownership, so audience members use the connected app's upstream authority.

| Template | Allowed native API bases |
| --- | --- |
| `mulesoft-exchange` | `https://anypoint.mulesoft.com/graph/api/v2`, `https://anypoint.mulesoft.com/exchange/api/v2` |
| `mulesoft-platform` | `https://anypoint.mulesoft.com/accounts/api`, `https://anypoint.mulesoft.com/apimanager/api/v1`, `https://anypoint.mulesoft.com/cloudhub/api` |

These are US control-plane definitions with concrete path bases, rather than permission to reach the entire Anypoint host.
Delete unused bases from your copy before creation when you need a narrower connection.
EU, Canada, Japan, India, Australia and government control planes are not aliases for the US token and API origins; this package does not select regions dynamically.
No Mule application host, Maven host or arbitrary returned URL is added automatically.

The authentication contract is the existing `client_credentials` engine with `client_secret_post`.
It posts URL-encoded `grant_type`, `client_id` and `client_secret` to `https://anypoint.mulesoft.com/accounts/api/v2/oauth2/token` and places the acquired `access_token` as Bearer authorization on business calls.
The templates leave `scopes` empty because the documented request uses the permissions assigned to the connected app; the definitions do not invent scope identifiers or request `full` authority.
See MuleSoft's [Exchange connected-app instructions](https://docs.mulesoft.com/exchange/connected-app-authentication) and [client-credentials token example](https://docs.mulesoft.com/access-management/connected-app-bearer-token-example).

### Token lifetime limitation

MuleSoft's documented response contains `access_token` and `token_type` and can omit `expires_in`.
The template maps `expires_in` when present; it does not invent an expiration when absent.
The current service accepts a token without expiry and caches it until its authorization/credential configuration changes or setup is renewed.
It does not infer expiry from a business HTTP 401 or replay that request.
If Anypoint rejects a cached token and no expiry was supplied, use operator Connect to renew the stored machine setup before another attempt.
This is a recovery limitation, not a claim that the provider token never expires.
Secret rotation also invalidates superseded derived credentials through the existing engine.

## Read workflows and permissions

Bind selected operations with contract major `1`, enabled state and empty options.
The package exports `mulesoftProvider`; it installs no provider-specific authentication runtime.

| Operation | Request, inputs and upstream permission |
| --- | --- |
| `mulesoft.exchange.assets.search` | Graph v2 `POST /graphql`; optional `searchTerm`, `organizationIds`, `types`, `public`; `latestVersionsOnly` defaults true; `offset`/`limit`. Private Exchange reads require Exchange Viewer for the intended groups. |
| `mulesoft.exchange.assets.get` | Graph v2 exact asset by required `groupId`, `assetId`, `version`; reads identity, name, description, type and lifecycle status. |
| `mulesoft.exchange.assets.versions` | Graph v2 asset by required `groupId`, `assetId`; returns documented `otherVersions { version }` metadata. |
| `mulesoft.organizations.get` | Accounts `GET /organizations/{organizationId}`; selected identity/name and child-group IDs only; relevant View Organization permission. |
| `mulesoft.environments.list` | Accounts `GET /organizations/{organizationId}/environments`; `offset`, `limit`, optional exact `name`, partial `search`, `isProduction` and environment `type`; relevant View Environment permission. |
| `mulesoft.apis.list` | API Manager `GET /organizations/{organizationId}/environments/{environmentId}/apis`; paging and optional `query`, `instanceLabel`, `productVersion`, `family`, `sort`, `ascending`; requires View APIs Configuration. |
| `mulesoft.cloudhub.applications.list` | CloudHub `GET /applications`; required organization/environment IDs become `X-ANYPNT-ORG-ID` and `X-ANYPNT-ENV-ID`; requires Read Applications in that environment. |

Exchange Viewer does not establish Access Management, API Manager or Runtime Manager permissions.
Set those independently in Anypoint's Connected Apps Scopes Documentation, using the selected business groups and environments.
A visible named operation only establishes definition compatibility and installation; Anypoint remains responsible for permission enforcement.
Sources: [Exchange Graph v2 query contract](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/exchange-graph-http/minor/2.0/pages/Querying%20the%20graph/), [Access Management OpenAPI](https://dev-portal.mulesoft.com/apis/access-management/api.yaml), [API Manager OpenAPI](https://dev-portal.mulesoft.com/apis/api-manager/api.yaml), [CloudHub OpenAPI](https://dev-portal.mulesoft.com/apis/cloudhub/api.yaml) and [connected-app scope guidance](https://docs.mulesoft.com/access-management/creating-connected-apps-dev).

```ts
const result = await service.capability("my-exchange", "mulesoft.exchange.assets.search", {
  searchTerm: "orders",
  organizationIds: ["the-business-group-id"],
  offset: 0,
  limit: 20,
});
if (result.outcome === "success") {
  // Inspect result.data.assets.
}
```

Use actual IDs from the selected control plane; the helper never resolves names fuzzily.
Organization and business-group IDs can identify different levels of the hierarchy, and environment IDs must belong to the group containing the resource.

## Pagination, envelopes and safe output

Search, environments and API Manager return one page per call, defaulting to 20 items with local limits of 1-100.
Call the next offset explicitly; there is no automatic fan-out or pagination loop.
API Manager `offset`/`limit` count assets, each with nested API instances; they do not count flattened instances.
Environment results retain `total`; API Manager results retain `total` and `assets` from the response schema.
CloudHub returns one application array; no unsupported cursor or offset is invented.
Its request fixes `retrieveStatistics=false`, `period=3600000`, `intervalCount=50` to satisfy the documented request parameters without requesting application statistics.
This CloudHub endpoint is not the CloudHub 2.0 deployment inventory API.
The versions helper exposes `otherVersions`; it does not assert that a hidden pagination mechanism or stable version snapshot exists.

REST named results project selected inventory fields.
They exclude organization owner/entitlement metadata, environment client IDs and CloudHub application properties, network configuration and package details.
Broader native responses can contain sensitive configuration; the named projection is deliberately narrower.
The Graph helpers return `outcome`, `httpStatus`, `data` and safe generic `errors` with field paths.
Errors without data are explicit failures; errors with confirmed data are explicit partial results.
HTTP 400 Graph error envelopes are parsed without relabeling the transport status as successful.
No provider error text is copied into named errors.
HTTP 429 raises `mulesoft-rate-limited` and preserves a valid `Retry-After` delay.
Other HTTP failures, invalid envelopes and responses above 8 MiB fail explicitly.
No operation retries a request, follows a redirect or forwards credentials to an asset's returned URL.

## Native access and boundaries

The same definition can make native requests within its saved API bases:

```ts
const response = await service.fetch("my-platform", "/organizations/the-group-id/environments", {
  headers: { "Tableau-Service-Host": "https://anypoint.mulesoft.com/accounts/api" },
});
```

Native routing preserves the provider's response, pagination and status; it does not apply the named inventory projections.
The [Exchange REST API](https://docs.mulesoft.com/exchange/exchange-api) is separate from Exchange Graph and the Maven Facade API.
This package does not use username/password login, embedded connected-app Basic credentials, deployment operations, API policy changes or client secret management.
For a custom integration API, create a separate definition with that API's actual destination and native authorization contract.
Do not forward the control-plane Bearer token to a Mule application endpoint merely because the application was listed in inventory.

## Verification

`node --test test/mulesoft.test.ts` verifies all seven operations through the installed package and validated templates using synthetic upstream responses.
It covers the native grant form, raw token mapping with optional expiry, Bearer placement, filters, explicit paging, environment headers, response projections, Graph failure/partial outcomes, safe HTTP errors and rejection of arbitrary host/path inputs.
The request contracts were inspected against the official sources linked above; no live control-plane or private workspace calls were used.

`test/mulesoft-intake.test.ts` additionally exercises the real local service with a TLS stand-in and Postgres, including missing-expiry token caching, business 401 without replay, and explicit Connect renewal.
That test passed using the repository's local Postgres/Redis global setup with the supplied test tooling.
No connected-app credential, deployment, paid call or mutable private action was performed.

## Call your own MuleSoft-managed API

Use `mulesoft-client-headers` for an API whose gateway extracts the client ID and secret from two HTTP headers.
Use `mulesoft-client-basic` when the gateway expects HTTP Basic.
Replace the template’s reserved `https://api.example.invalid` destination with the exact HTTPS API base supplied by its owner and grant the intended Tableau site audience.
Register or obtain access for the consumer application under the API’s client ID enforcement policy.
The API owner's policy controls which headers or Basic scheme it accepts. [MuleSoft client ID enforcement](https://docs.mulesoft.com/mule-gateway/policies-included-client-id-enforcement)

For paired headers, set `usernameHeader` to the ID header and `passwordHeader` to the secret header.
The defaults are `client_id` and `client_secret`.
Store the ID as the structured credential's `username` and the secret as its `password` through the console, CLI or personal SDK credential flow.
The service places both sealed values on the outbound request, so the app only supplies its endpoint and business inputs.

```ts
// inventory-api is a definition pointed at the organization's inventory API.
const response = await service.fetch("inventory-api", "/items?limit=25");
if (!response.ok) throw new Error(`Inventory API returned HTTP ${response.status}`);
const inventory = await response.json();
```

The business API owner defines the actual route, payload, limits and response.
The service forwards one native request to the saved base.

## Extended runtime metadata and Metrics API reporting

Six additional reads deepen the package without broadening the existing Exchange or Platform connection destinations.
Three metadata reads reuse the platform template: `mulesoft.cloudhub.applications.get`, `mulesoft.cloudhub.schedules.list` and `mulesoft.apis.get`.
Three Metrics API operations require the separate opt-in `mulesoft-monitoring` template: `mulesoft.monitoring.metrics.list`, `mulesoft.monitoring.metrics.describe` and `mulesoft.monitoring.metrics.query`.
All remain US control-plane workflows; no implicit regional host substitution is added.

The [CloudHub API reference](https://docs.mulesoft.com/cloudhub/cloudhub-api-reference), [CloudHub public API portal](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/cloudhub-api/), [CloudHub OpenAPI](https://dev-portal.mulesoft.com/apis/cloudhub/api.yaml) and [API Manager OpenAPI](https://dev-portal.mulesoft.com/apis/api-manager/api.yaml) establish the metadata routes and authority.
Single-app metadata uses `GET /cloudhub/api/applications/{domain}` with explicit organization/environment headers and Read Applications authority.
Output contains selected domain/status/runtime/worker/region metadata, excluding application properties, package/download details, owners and network configuration.
Schedules use `GET /cloudhub/api/applications/{domain}/schedules` with the same context headers and return selected identity, enabled/status, last-run and schedule fields.
Execution URLs are omitted and no scheduler is run or changed.
These are CloudHub 1.0 routes; the official CloudHub reference explicitly warns that these schedule endpoints do not return CloudHub 2.0 scheduler/domain details.

API instance metadata uses `GET /apimanager/api/v1/organizations/{organizationId}/environments/{environmentId}/apis/{environmentApiId}`.
View APIs Configuration is required by the source's connected-app permission declaration.
The result projects version/deprecation/activity metadata and compact deployment/runtime identity, excluding endpoint addresses, policy/configuration payloads and other unrelated data.
The existing `mulesoft.apis.list` discovers environment instances; it pages assets with nested instances, while the new get selects one explicit instance.
No proxy deployment, policy application or credential administration is performed.

### Metrics API connection and authority

`mulesoft-monitoring` uses the already supported US connected-app client_credentials grant with form client_secret_post and Bearer placement.
Its only data base is `https://anypoint.mulesoft.com/observability/api/v1`.
The existing Platform template does not acquire this authority automatically.
The same documented missing-expiry/connect recovery limitation described above applies to this copied grant configuration.
Configure the connected app's access only for the business groups/environments/entities needed by the Data App.
The [official Metrics API access-control page](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/metrics-api/minor/1.0/pages/5pb-gye/Access%20Control/) states that users/connected apps inherit metric read access from Mule entities: Runtime Manager Read application for applications and API Manager View APIs Configuration for APIs, including Flex Gateway APIs.
Metric discovery or a configured connection does not prove visibility of any particular runtime entity or time period.

The [Metrics API portal](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/metrics-api/minor/1.0/) and [published OpenAPI](https://dev-portal.mulesoft.com/apis/metrics/api.yaml) prove the exact routes, Bearer header, body and envelope.
Use `metrics.list` for `GET /metric_types`, then `metrics.describe` for `GET /metric_types/{metricName}:describe` before relying on a measurement/dimension in a deployment.
The descriptor returns native names, attributes, measurements and optional labels/descriptions/data types.
Some older examples use shorter metric namespace aliases; the named query accepts the current documented namespaces below and does not invent an alias fallback.

### Bounded aggregate time-series queries

`mulesoft.monitoring.metrics.query` issues one non-mutating `POST /metrics:search` with a generated AMQL query.
It accepts organizationId (the business-group/sub-organization ID), environmentId, metric, measurement, aggregate, startTime/endTime epoch milliseconds and interval.
Metrics are restricted to `mulesoft.app.inbound`, `mulesoft.app.outbound`, `mulesoft.app.message`, `mulesoft.api.summary` or `mulesoft.entity`.
Measurements are restricted per metric to the documented requests/response-time/size or message-count choices.
Aggregation choices are sum, avg, min, max and count, preserving the distinction between summing a measured count and counting values.
No percentile interpretation is invented from conflicting percentage examples.
Optional entityId restricts app.id, api.instance.id or entity.id as appropriate.
Optional groupBy is none, entity or API summary status group; client IP, URL path, geographic and arbitrary private attributes are not named query dimensions.

The generated query always includes timestamp, at least one aggregate, required timestamp/business-group/environment filters, ascending time order and the selected time-series interval.
Identifiers are validated before interpolation, and no raw AMQL, string expression, arbitrary dimension or mutable request is accepted.
For example, use:

```json
{
  "organizationId": "business-group-id",
  "environmentId": "environment-id",
  "metric": "mulesoft.app.inbound",
  "measurement": "requests",
  "aggregate": "sum",
  "startTime": 1767225600000,
  "endTime": 1767229200000,
  "interval": "PT5M",
  "limit": 500,
  "offset": 0
}
```

The [supported-metrics page](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/metrics-api/minor/1.0/pages/gk6-9r3/Supported%20Metrics/) documents 30-day metric retention, one-minute granularity for seven days and five-minute granularity for thirty days.
Local windows are ordered and bounded to seven days for PT1M or thirty days for PT5M/PT1H/P1D.
These span bounds do not prove that a requested older time range still exists; retention, metric support and actual visibility remain provider facts.
The [official examples](https://anypoint.mulesoft.com/exchange/portals/anypoint-platform/f1e97bc6-315a-4490-82a7-23abe036327a.anypoint-platform/metrics-api/minor/1.0/pages/r4i-g1p/Examples/) establish app request-volume and API status-group query patterns.
The current monitoring documentation warns that endpoint.type and endpoint.operation are no longer valid attributes of mulesoft.api.summary; the helper does not emit them.

Limit is 1-2000, default 500; offset is locally bounded to 1,000,000.
Only URI pagination parameters are sent, avoiding a conflicting LIMIT/OFFSET in the AMQL body.
Output includes actual httpStatus, generated query, native scalar rows and nullable nextOffset/hasMore evidence.
Pagination links are validated against the exact Metrics API origin/route and used only to extract a strictly advancing numeric offset; they are never requested or given credentials.
Missing pagination metadata stays unknown instead of claiming complete collection from a short page.
Time-series timestamps retain epoch-millisecond bucket starts and returned values are not filled, aligned, converted into rates or declared exact across missing buckets.
Every call returns one bounded page, not a snapshot or full environment rollup.
HTTP, 429, malformed and oversized responses use the existing safe MuleSoft error contract without replay.

### Deferred surfaces and evidence

The [CloudHub 2.0 API reference](https://docs.mulesoft.com/cloudhub-2/ch2-api-reference) establishes distinct Runtime Fabric and Application Manager bases.
The [Application Manager OpenAPI](https://dev-portal.mulesoft.com/apis/amc-application-manager/api.yaml) lists deployment metadata, but its inspected list operation expresses filtering/paging as a deploymentQuery object without a sufficiently clear tested wire encoding in the public examples used here.
No named CloudHub 2.0 deployment inventory, private-space/network or mutable runtime operation is invented to close that gap.
An operator can define an independently scoped native integration once its destination, permission and query contract are verified for the intended deployment.
Existing Exchange asset/version reads remain metadata discovery; neither Exchange Graph nor API Manager inventory is relabeled as operational traffic analytics.

`test/mulesoft.test.ts` now exercises all thirteen package operations through their validated real templates.
`test/mulesoft-monitoring.test.ts` adds AMQL scope/time/measurement/granularity checks, safe next-offset extraction, unknown completeness, untrusted link/HTTP/malformed failures, no replay and existing-template destination isolation.
Together `node --test test/mulesoft.test.ts test/mulesoft-monitoring.test.ts` passes 26 synthetic tests.
No live tenant, metric row, runtime application, scheduler, API instance, deployment or credential was accessed or changed.
