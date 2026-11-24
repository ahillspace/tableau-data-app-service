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
