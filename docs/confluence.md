# Confluence Cloud data operations

The Confluence package supplies thirteen opt-in operations for visible sites, spaces, pages, blog posts, labels, content properties and CQL search, plus explicit page creation and version-checked page updates.
Every content request uses `https://api.atlassian.com/ex/confluence/{cloudId}` with an operator-configured UUID `cloudId`.
V2 operations append `/wiki/api/v2`; CQL search uses the separately documented `/wiki/rest/api/search` endpoint.
The package never substitutes Jira paths or invents a v2 search endpoint.

## Authentication and scopes

The `confluence-cloud-oauth` template uses Atlassian's public-app 3LO flow with a JSON token request, sealed client secret, expiring access token and rotating refresh token through TDAS's existing protocol engine.
It starts with only `read:page:confluence` and `offline_access`, separate from the Jira scopes.
Create one distributable app for the integration, configure its callback URL and Confluence permissions, and store its client secret through the write-only operator API.
The [Confluence 3LO guide](https://developer.atlassian.com/cloud/confluence/oauth-2-3lo-apps/) documents consent, gateway URLs, accessible resources and rotating refresh-token handling.

The `confluence-cloud` template supports Basic authentication with an Atlassian account email and scoped API token for operator-controlled scripts or internal integrations.
Connect them as a sealed basic credential, with the email as username and token as password.
Do not use the account password.
Atlassian documents the exact [scoped-token gateway](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/) and recommends [3LO apps rather than collecting customer tokens](https://developer.atlassian.com/cloud/confluence/basic-auth-for-rest-apis/) for distributed integrations.
The static definition's `scopes` do not acquire or widen API-token scopes.

Both templates default to personal ownership and let the operator restrict the definition's audience.
Stored credentials are never returned to a Data App.
Each content operation requires public binding options `{ cloudId }`, which callers cannot override in operation input.
OAuth users can use `confluence.sites.list` with empty options to discover authorized site IDs and per-site scopes; this operation is not available to the Basic-token template.
Site discovery returns IDs, names and scopes without returning provider site URLs as destinations.

| Operation family | Relevant OAuth scope |
| --- | --- |
| Pages, blog posts, their labels and content-property reads | `read:page:confluence` |
| Space reads | `read:space:confluence` |
| CQL content search | `search:confluence` classic, or the documented granular `read:content-details:confluence` |
| Page creation and updates | `write:page:confluence`; updates also need page-read scope for preflight validation |
| Refresh-token access | `offline_access` |

Operators must explicitly enable any additional approved scopes before using the corresponding operation.
Attaching an operation does not change grants, and site/content permissions remain authoritative.

## Operations and results

| Operation | Behavior |
| --- | --- |
| `confluence.sites.list` | OAuth-only accessible site IDs and scopes. |
| `confluence.spaces.list`, `confluence.spaces.get` | Space IDs, keys, names, state and optional descriptions. |
| `confluence.pages.list`, `confluence.pages.get` | Page metadata, version and explicitly requested body representation. |
| `confluence.pages.create`, `confluence.pages.update` | Explicit published-page creation or current-page content update. |
| `confluence.blogposts.list`, `confluence.blogposts.get` | Blog-post metadata, versions and optional bodies. |
| `confluence.labels.list` | Labels for an explicit `pages` or `blogposts` content ID. |
| `confluence.properties.list`, `confluence.properties.get` | Native JSON property values, keys and versions. |
| `confluence.search.cql` | A bounded CQL search through the supported v1 search endpoint. |

Content operations return `{ data, pagination }`.
`data` is a projected native object or result collection; provider transport links and unrequested nested objects are omitted.
Property values retain their arbitrary JSON shape because they are application data, and page-body strings retain author-supplied markup or serialized ADF.
Neither content nor property values are interpreted as request destinations.

V2 list operations accept opaque `cursor` values and `limit` from 1-250.
Documented array query parameters use repeated parameters, including `space-id`, IDs and status selections.
The adapter extracts `pagination.nextCursor` from a compatible next link for the same site and action.
Known relative Confluence API links are mapped back to the fixed gateway; foreign hosts, different cloud IDs and different operations are rejected as continuations.
Raw links are never returned or followed.
Call the same operation with the original filters and the next cursor to continue.
There is no automatic pagination, and live content changes can alter page membership.

```ts
const page = await service.capability("confluence", "confluence.pages.list", {
  "space-id": ["456"],
  "body-format": "storage",
  limit: 50,
});
```

The [v2 Page API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/), [Space API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-space/), [Blog Post API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-blog-post/), [Label API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-label/), and [Content Properties API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-content-properties/) define these contracts.
The [current v2 OpenAPI](https://dac-static.atlassian.com/cloud/confluence/openapi-v2.v3.json) was used to verify parameter names, enum values, serialization, limits, body formats and response versions.

## CQL search remains a v1 operation

```ts
const result = await service.capability("confluence", "confluence.search.cql", {
  cql: 'type=page AND space="DOC" AND title~"Finding"',
  limit: 50,
});
```

The [CQL search endpoint](https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-search/) accepts the query unchanged and returns matched content metadata and excerpts.
The named operation locally caps each search page to 100 results and accepts the provider's opaque cursor.
It does not offer arbitrary expansions, user-search endpoints or caller-supplied transport paths.
Quoted CQL terms must be constructed with the intended query semantics by the app; TDAS does not rewrite the query.

## Storage markup and ADF

Page reads can request `storage` or `atlas_doc_format` with `body-format`.
Page writes use the documented `{ representation, value }` body object.
For storage representation, `value` is the Confluence storage-format markup string.
For `atlas_doc_format`, `value` is a serialized JSON ADF document, with `type: "doc"`, `version: 1` and a `content` array.
The adapter validates that outer ADF structure and sends the original serialized string without flattening or double encoding it.
It does not execute macros or render returned markup in the Data App.
Full schema and macro compatibility remain Confluence's responsibility.

```ts
await service.capability("confluence", "confluence.pages.create", {
  spaceId: "456",
  parentId: "789",
  title: "Reviewed finding",
  body: { representation: "storage", value: "<p>Finding details</p>" },
});
```

## Version-checked page updates

Read the page and retain its `version.number` before preparing an edit.
Supply that value as `expectedVersion`, together with the full intended title and replacement body.
The operation makes a fresh GET to confirm that the page is still current and has exactly that version, then sends PUT with `version.number: expectedVersion + 1`.
The provider's version check remains authoritative for changes that race with the preflight read.
No stale version is silently replaced with a newer one.

```ts
await service.capability("confluence", "confluence.pages.update", {
  pageId: "123",
  expectedVersion: 3,
  title: "Reviewed finding",
  body: { representation: "storage", value: "<p>Reconciled details</p>" },
  versionMessage: "Reviewed the finding",
});
```

The update operates only on current pages and does not expose draft transitions, restoration, moves or ownership transfer.
This distinction matters because the underlying API can interpret a current-status update of a trashed page as restoration rather than a content edit.
A changed status/version or HTTP 409 produces `confluence-version-conflict`.
Read and reconcile the latest page before deciding on another edit; the package never retries or automatically merges content.
An uncertain create or update outcome must be reconciled using confirmed IDs and current content instead of automatically resubmitting the write.

## Errors and verification

Other HTTP failures become `confluence-http-error`, and HTTP 429 becomes `confluence-rate-limited` with a validated integer wait hint when supplied.
Provider error text is not reflected in diagnostics.
Unexpected or oversized responses become `confluence-invalid-response` or `confluence-response-too-large`; named JSON results are capped at 8 MiB.
No operation follows arbitrary links or falls back to a different site or credential.
Focused synthetic tests cover template installation, separate scopes, gateway/v1/v2 paths, query arrays, safe cursors, projected metadata, storage/ADF handling, expected-version preflight, concurrent conflicts and failures without mutation replay.
No live tenant, credential, authenticated call or content edit was used for verification.
