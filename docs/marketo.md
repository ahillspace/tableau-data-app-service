# Marketo Engage reporting

`marketoProvider` supplies five read-only operations for one exact Marketo REST instance.
The `marketo` preset ships with the reserved `https://tenant.invalid` destination and cannot access a tenant until deliberately configured.
Copy the REST endpoint from Admin > Integration > Web Services, then replace the preset API host with the exact instance `/rest` base.
Configure the matching exact `instanceOrigin` on operation bindings; named operations accept only standard HTTPS `*.mktorest.com` origins, without ports or arbitrary hosts.
A mismatched definition host prevents requests rather than redirecting credentials.

For renewable credentials, select `marketo-custom-service`, enter the LaunchPoint custom service's public client ID and save its client secret in the definition's sealed application-secret field.
Set the Identity endpoint to `https://<instance>.mktorest.com/identity/oauth/token` and the API base to the same origin's `/rest`.
Use a dedicated API-only user with Read-Only Activity for the activity routes and the documented Read-Only Assets permission for the program routes.
The stored shared connection coordinates acquisition across replicas, caches the returned bearer for its remaining lifetime, and reacquires on expiry or client-secret rotation.
The Identity POST uses the query encoding documented by Adobe.
Keep request targets out of any upstream proxy logs you operate.
The service omits Identity query values from its logs and discards the API owner's email returned in the Identity response.
Business reads use the Authorization header.
The custom service's API-only user controls authority.
If Marketo invalidates an otherwise unexpired grant, use the reported upstream error to reconcile the shared connection before requesting another read.
[Adobe authentication](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/authentication) and [Identity API definition](https://raw.githubusercontent.com/AdobeDocs/marketo-apis/main/static/swagger-identity.json)

Operators with an existing access token can use the `marketo` preset and replace its sealed token before expiry.
Both presets support the same five reporting operations.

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
A supplied `requestId` is preserved.
The result omits that field when the envelope has none.
HTTP failures and 429 hints use the shared bounded reader without retries.
Missing paging tokens, wrong activity types and oversized pages fail explicitly.
Native definition permissions remain separate from named projections and can grant broader API authority if an operator chooses them.

Sources: [current authentication](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/authentication), [endpoint permissions and routes](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/endpoint-reference), [paging tokens](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/paging-tokens), [activities and upcoming list limit](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/lead-database/activities), and [program browsing](https://experienceleague.adobe.com/en/docs/marketo-developer/marketo/rest/assets/programs).
The [official Identity OpenAPI](https://github.com/AdobeDocs/marketo-apis/blob/main/static/swagger-identity.json) records the machine-grant limitation.
Synthetic preset, wire, privacy and failure coverage is in `test/marketo.test.ts`.
No live instance, client credential exchange or private data was accessed.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
