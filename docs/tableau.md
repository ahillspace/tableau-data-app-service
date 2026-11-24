# Independent Tableau site reporting

`tableauProvider` from `src/extensions/tableau/operations.ts` exposes eight read-only REST inventory operations for a connected Tableau Cloud or Server user.
This is an external Data App connection, distinct from TDAS installation authentication, the operator's deployment identity and the Tableau identity used to enter a Data App.
Never reuse an installation/deployment PAT or session for these reports.
No operation changes Tableau content, permissions, users, site settings or PAT policy, and no live Tableau account is used by the provider tests.

## Exact site and credential acquisition

The `tableau` catalog template uses the dedicated `tableau_pat` acquisition flow and personal ownership.
Replace the reserved server placeholder and configure the exact API version, authoritative site LUID and sign-in content URL before connecting:

```json
{
  "apiHosts": ["https://YOUR_SERVER/api/3.30/sites/11111111-1111-4111-8111-111111111111"],
  "authentication": {
    "method": "tableau_pat",
    "apiVersion": "3.30",
    "siteContentUrl": "YOUR_SITE_CONTENT_URL",
    "siteId": "11111111-1111-4111-8111-111111111111",
    "sessionCacheSeconds": 1800
  },
  "credentialPlacement": { "kind": "header", "name": "X-Tableau-Auth" }
}
```

The sole API base contains the same site LUID and version as authentication.
The site content URL is its exact sign-in URL segment, not its display name and not its LUID.
An empty content URL is meaningful only for a Tableau Server default site, not an instruction to discover/select the first site.
Use the exact Cloud pod or Server origin, not a login/SSO portal, wildcard host or a different site.
The template has no scopes because a PAT inherits Tableau user/site permissions rather than accepting OAuth read scopes.
Select a suitably restricted reporting identity, with no administrator role merely to fill out a dashboard.
Private Server access remains subject to the operator's explicit network policy; the package does not bypass it.

Supply a dedicated `{ "kind": "tableau-pat", "name": "PAT name", "secret": "PAT secret" }` through sealed connection credentials.
The [official PAT sign-in contract](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_concepts_auth.htm) posts JSON to the same server's `/api/VERSION/auth/signin` with PAT name/secret and `site.contentUrl`.
The shared auth flow validates the returned site LUID/content URL before accepting the minted session and placing it in `X-Tableau-Auth` for subsequent calls.
The package itself receives no PAT, session token, login cookie or deployment credential and makes only relative GET requests under the authenticated definition's sole site base.
No server, site, path, credential or header override is accepted from a Data App caller.
An ID is a literal UUID-shaped Tableau LUID; there is no name guessing, fuzzy lookup, impersonation or cross-site discovery.

Cloud site settings control PAT eligibility and lifetime; new sites can disable PAT creation by default.
Do not automatically change that policy or elevate a user to obtain access.
[Cloud PAT documentation](https://help.tableau.com/current/online/en-us/security_personal_access_tokens.htm) states that an unused PAT expires after 15 consecutive days and active PAT lifetime depends on site configuration.
Server PATs default to one year, subject to [Server configuration](https://help.tableau.com/current/server/en-us/security_personal_access_tokens.htm).
Reauthentication cannot restore an expired/revoked PAT; replace it through the user's authorised credential lifecycle.

Tableau documents a 120-minute session-token lifetime for Cloud and a typical 240-minute lifetime on Server, where administrators can configure the idle limit. [Authentication reference](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_authentication.htm)
`sessionCacheSeconds` is a conservative local session-cache policy, not an upstream expiry assertion.
The PAT sign-in response's `estimatedTimeToExpiration` is an estimate of PAT lifetime in DAYS:HH:MM and must not be used as the session token's TTL.
Cloud explicitly warns that another sign-in with the same PAT terminates its prior session, even at a different site.
Use a separate PAT per connection and do not use it concurrently outside TDAS; shared auth owns serialized sign-in/session reuse rather than signing in once per inventory operation.
An explicit disconnect attempts to sign out the last cached session after removing local access.
A session rejection invalidates only the exact cached session that received the 401, and a subsequent request can sign in again.
PAT revocation remains a separate user/account lifecycle; this reporting package contains no PAT management endpoint.
No business request is automatically replayed after an expired-session or permission failure.

## Reporting operations and permissions

| Operation | Source and result |
| --- | --- |
| `tableau.projects.list` | Paged visible projects and optional hierarchy/content counts |
| `tableau.workbooks.list` | Paged Read-permitted workbook metadata |
| `tableau.workbooks.get` | One workbook's selected metadata by LUID |
| `tableau.workbooks.views` | The workbook's visible views and optional native usage counts |
| `tableau.views.list` | Paged visible site views and optional native usage counts |
| `tableau.views.get` | One visible view's metadata and optional usage count |
| `tableau.datasources.list` | Paged datasource metadata subject to Connect permission |
| `tableau.datasources.get` | One datasource's selected metadata subject to Connect permission |

The official [workbook/view methods](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_workbooks_and_views.htm), [datasource methods](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_data_sources.htm) and [project methods](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_projects.htm) establish each path, response and permission requirement.
Nonadministrators receive only the content they own or have the applicable Read permission for; datasource metadata specifically requires Connect permission.
A viewer's successful sign-in does not imply site-wide inventory or every datasource's visibility.
These are visibility-filtered metadata pages, not an administrative permission audit or a statement of effective permissions for another user.
Denied resources remain failures, and inaccessible content is not filled with invented records or zero usage.

Projections retain LUID/name, relative content identity, selected business descriptions, project/owner IDs, dates, size/type, applicable certification/extract flags and native usage/content counts.
Owner emails/usernames, connection server addresses/ports/passwords, arbitrary webpage/download URLs, extract contents, raw error text and retired acceleration configuration are omitted.
A relative `contentUrl` is provider metadata, not a newly authorised destination or a returned session-bearing link.
Workbook embedded view expansion is omitted; use the explicit workbook views operation for that collection.
Boolean/numeric metadata can be native JSON values or Tableau's documented string representations and is retained as returned; pagination alone is normalized to safe integers.
No data CSV, images, PDF, packaged workbook/datasource download, VDS query, refresh or mutation endpoint is exposed.

The current [version table](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_concepts_versions.htm) lists 3.30 for 2026.3.
The template selects that version explicitly; older Server installations must use their own supported version consistently in the API base and authentication.
The initial inventory methods predate 3.30 and Get View is documented from 3.0, but the package does not auto-negotiate versions or silently switch a server/API base after a failure.
A permission, version or missing-resource response remains an explicit upstream status.

## Pagination and Data App use

Site inventories use `pageNumber` starting at 1 and `pageSize` from 1 to 1,000, defaulting to 100.
The adapter validates echoed page metadata and returns normalized `totalAvailable` plus `nextPageNumber` derived from the provider's pagination.
That total describes the connected user's query population, not all content on a site.
Only documented direct view arrays and singular collection wrappers are accepted; missing collections, unusable counters or mismatched pages fail explicitly.
An empty singular wrapper is accepted for a documented zero-total inventory rather than inferred from an arbitrary success object.
Workbook views has no documented paging parameters and returns its bounded collection without fabricating continuation or a site-wide total.
Every response is bounded to 8 MiB, and an oversized unpaged response fails as a whole.

```ts
const page = await service.capability<{
  items: Array<{ id: string; name: string }>;
  pagination: { pageNumber: number; pageSize: number; totalAvailable: number; nextPageNumber: number | null };
}>("tableau-reporting", "tableau.workbooks.list", { pageSize: 100 });
```

Continue with the same operation/connection and returned next page when it is non-null.
No request automatically enriches another resource, pages a site or retries a provider operation.
Tableau updates its search index asynchronously; newly published resources can be absent initially, and concurrent changes mean multi-page reads are not transactional snapshots.
`includeUsageStatistics` is explicit on view operations, false by default, and returns the provider's available total-view count rather than a daily/unique-user metric.
HTTP429 retains a safe whole-second Retry-After when supplied, including when the body is HTML; no export-specific concurrency limit is misrepresented as an inventory-wide quota.
HTTP401/403/version/missing-resource statuses remain visible through the upstream error contract without exposing provider bodies or session tokens.

## Metadata API boundary and verification

The [Metadata API](https://help.tableau.com/current/api/metadata_api/en-us/docs/meta_api_auth.html) can reuse a site credentials token at `/api/metadata/graphql`, but it is outside this first REST-only package and its exact site-prefix allowlist.
The current source states that Cloud requires Data Management beginning October 2026, with an existing-user transition until June 2027; Server enablement/licensing rules differ.
No arbitrary GraphQL, Metadata API host widening, external asset enumeration or enabling action is bundled into this reporting definition.
A future fixed metadata projection needs separate source, licence and permission verification.

`node --test test/tableau.test.ts` checks the independent PAT template, eight discoverable read contracts, actual fixed-site destination/header placement, resource/collection projections, source-backed JSON shapes, page validation, empty responses, caller boundaries, no-replay errors and the response bound with synthetic fixtures.
Shared PAT acquisition/cache/sign-out tests establish the auth lifecycle separately.
No real Cloud/Server session, deployment PAT, metadata query, content read or Tableau write was used.
