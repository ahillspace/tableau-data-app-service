# Marketo Engage reporting

`marketoProvider` supplies five read-only operations for one exact Marketo REST instance.
The `marketo` preset ships with the reserved `https://tenant.invalid` destination and cannot access a tenant until deliberately configured.
Copy the REST endpoint from Admin > Integration > Web Services, then replace the preset API host with the exact instance `/rest` base.
Configure the matching exact `instanceOrigin` on operation bindings; named operations accept only standard HTTPS `*.mktorest.com` origins, without ports or arbitrary hosts.
A mismatched definition host prevents requests rather than redirecting credentials.

Create a LaunchPoint custom service owned by a dedicated API-only user, obtain a preissued access token through your approved token process, and store only that token through TDAS's sealed shared token form.
Use least-authority Read-Only Activity for activity routes and the documented Read-Only Assets permission for program metadata.
The shipped static template does not acquire or refresh this short-lived token; replace it before expiry through the approved credential workflow.
Marketo documents a shared client-credentials machine grant, but its current official Identity OpenAPI declares POST credentials as query parameters, while the existing TDAS machine engine sends form body credentials.
Automatic machine acquisition is deferred until an evidenced wire format and safe shared protocol support align; this package does not assume form-body support or place a secret in public configuration.
The API uses only `Authorization: Bearer` placement.
Adobe removed query-string access-token authentication on August 31, 2026; no such fallback is implemented.
The custom service's API-only user controls authority, not OAuth scopes.

Bind `activityTypeIds` (1-10 IDs) for `marketo.activities.list` and optionally bind `leadIds` (1-30 IDs) to narrow activity visibility.
The list operation requires an explicit opaque `nextPageToken`, a `batchSize` of 1-300 and returns exactly one page with native `moreResult` and `nextPageToken`.
First call `marketo.activities.token` with a timezone-qualified `sinceDatetime` to obtain the starting date-based token.
Use `marketo.activities.types` to discover subscription-specific type IDs and names; its unpaginated metadata response is locally capped at 1,000 types.
Paging tokens are opaque, and long tokens can exceed provider URL limits; this bounded GET helper does not invent a POST override or silently truncate them.
Activity retention varies by type, and an empty page or `moreResult: false` is not a guarantee of an immutable historical snapshot.
No `listId` filter is exposed; Adobe has announced a December 30, 2026 restriction for lists of 10,000 or more leads.

Activity output retains durable activity IDs/GUIDs, pseudonymous lead ID, timestamp, type ID and primary attribute ID only.
Primary attribute values and all attributes are omitted because they can contain URLs, IPs, form fields and other personal data.
This remains potentially sensitive activity data; operator binding and audience selection matter.
No lead profile, email, membership export, bulk job, ingestion or write operation is exposed.

`marketo.programs.list` uses `maxReturn` (1-200), `offset` and an optional documented status filter.
A full page returns a candidate `nextOffset`, which can legitimately lead to an empty page; it is not a proven total or complete inventory.
`marketo.programs.get` reads one numeric program ID.
Program projections include ID, name, type, channel, status, workspace and timestamps, omitting descriptions, tags, costs and UI URLs.
Program browsing is metadata reporting, not a campaign performance or revenue aggregation API.

Marketo can return HTTP 200 with `success: false`.
The helper returns explicit `success`, `partial` or `error` outcomes, safe numeric error codes, a warning count and any confirmed projected rows; raw error/warning messages are not exposed.
HTTP failures and 429 hints use the shared bounded reader without retries.
Missing paging tokens, wrong activity types and oversized pages fail explicitly.
Native definition permissions remain separate from named projections and can grant broader API authority if an operator chooses them.

Sources: [current authentication](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/authentication), [endpoint permissions and routes](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/endpoint-reference), [paging tokens](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/paging-tokens), [activities and upcoming list limit](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/lead-database/activities), and [program browsing](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/assets/programs).
The [official Identity OpenAPI](https://github.com/AdobeDocs/marketo-apis/blob/main/static/swagger-identity.json) records the machine-grant limitation.
Synthetic preset, wire, privacy and failure coverage is in `test/marketo.test.ts`.
No live instance, client credential exchange or private data was accessed.
