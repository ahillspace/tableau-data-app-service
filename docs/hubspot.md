# HubSpot CRM data workflows

The HubSpot provider package supplies eight opt-in named operations for contacts, companies, deals and tickets.
The `objectType`, `fromObjectType` and `toObjectType` inputs are restricted to those four documented object types.
The package pins the stable `2026-09` APIs and the fixed `https://api.hubapi.com` host.
It does not follow provider paging links, infer account permissions, execute workflows or manage authentication credentials through named operations.

## Version and authentication

HubSpot's [version policy](https://developers.hubspot.com/docs/developer-tooling/platform/versioning) releases stable versions every March and September, keeps the newest version current for six months, and marks a version unsupported eighteen months after release.
The `2026-09` release is the stable version used for this implementation; moving to a later release requires an intentional package change and verification.
Legacy semantic-version endpoints are separate supported APIs, not fallback paths for this package.

The `hubspot-private` catalog template uses shared ownership and a static private-app access token.
Configure the private app's scopes in HubSpot, connect the token through TDAS's write-only credential flow, and restrict the definition's audience.
TDAS seals the credential and injects it as a bearer header.
Definition `scopes` do not acquire or change a private app's HubSpot scopes.
Operators can select personal ownership when each viewer should connect their own private-app credential.
The [private-app guide](https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview) describes token rotation, scope changes and account-permission constraints.

The `hubspot-oauth` template uses personal ownership for a public app's authorization-code flow.
Set the public app's client ID, save its client secret through TDAS's write-only secret field, and register the exact TDAS callback URL in HubSpot.
The template starts with only `crm.objects.contacts.read`.
Operators must explicitly choose any additional object-read, schema-read or write scopes the attached operations require and that the app is authorized to request.
There is no automatic scope widening when an operation is attached.

The template uses the documented HubSpot consent endpoint and form-encoded `/oauth/2026-09/token` endpoint with `client_secret_post` authentication.
Access tokens have a provider-supplied expiry, typically thirty minutes, and TDAS's existing protocol engine refreshes them with the stored refresh token.
The OAuth response mapping retains only access token, refresh token and expiry as sealed credential state; no token introspection endpoint is exposed as a capability.
Definitive `invalid_grant` responses require reconnecting instead of replaying business mutations.
The [current OAuth lifecycle guide](https://developers.hubspot.com/docs/api-reference/latest/authentication/manage-oauth-tokens) documents these grants and the provider's separate revocation API.
The template does not configure remote revocation because that endpoint requires a client-secret form parameter unsupported by the current generic revocation request mapping.
Disconnecting locally deletes the TDAS connection's credential; uninstall or revoke the app in HubSpot when remote authorization must also end.

## Named operations

| Operation | Behavior |
| --- | --- |
| `hubspot.objects.list` | Reads one page of up to 100 objects with selected properties, associations, history and an opaque `after` cursor. |
| `hubspot.objects.get` | Reads one object by its internal numeric ID. |
| `hubspot.objects.search` | Executes a bounded, read-only search with typed filters, a query, one sort and explicit properties. |
| `hubspot.objects.create` | Creates one object with explicitly supplied string-valued properties. |
| `hubspot.objects.update` | Patches one explicit object ID, retaining unspecified properties. |
| `hubspot.properties.list` | Reads property definitions and enumeration options for one object type. |
| `hubspot.properties.get` | Reads one property's metadata by internal name. |
| `hubspot.associations.read-batch` | Reads associations for 1-100 distinct source IDs, retaining native results, errors, status and per-source cursors. |

These operations use the [object APIs](https://developers.hubspot.com/docs/api-reference/latest/crm/using-object-apis), [property APIs](https://developers.hubspot.com/docs/api-reference/latest/crm/properties/guide), and [association APIs](https://developers.hubspot.com/docs/api-reference/latest/crm/associations/associate-records/guide).
Select the installed mutating operation and supply the exact object type, IDs and properties to perform a write.
No separate confirmation flag, implicit property assignment, fallback credential or automatic retry is added.
Deletion, merging, batch writes, schema mutations and arbitrary object types remain outside this package.

## Read and search

```ts
const page = await service.capability("hubspot", "hubspot.objects.search", {
  objectType: "deals",
  properties: ["dealname", "amount", "dealstage"],
  limit: 100,
  sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
  filterGroups: [{
    filters: [{ propertyName: "amount", operator: "GTE", value: "10000" }],
  }],
});
```

List and read inputs use arrays of property names; the adapter encodes documented list-query arrays as comma-separated query values.
Native record properties, associations, history and provider metadata remain in the result.
For object-list pagination, copy only `paging.next.after` into another call with the same object and settings.
The app must not fetch the provider's `link` directly with service credentials.

[CRM search](https://developers.hubspot.com/docs/api-reference/latest/crm/search-the-crm) has distinct constraints: up to 200 results per page, one sort rule, five filter groups, six filters per group and eighteen filters total.
The serialized search body is limited to 3000 characters.
Search cursors are decimal strings below 10000; unlike object-list cursors, they are not arbitrary opaque strings.
A query can expose at most 10000 results, even when `total` reports more.
Narrow the query into suitable independent partitions when the total reaches that cap; the package does not silently orchestrate partitions or claim completeness.
Newly changed records may take time to appear in search, and archived objects do not appear there.

Filter input variants enforce the documented operator enum and its required fields.
Comparisons and token operators take `value`; `BETWEEN` takes `value` and `highValue`; `IN` and `NOT_IN` take `values`; property-presence operators take no comparison value.
Enumeration-property matches are case-sensitive, and string-property `IN` and `NOT_IN` values must be lowercase.
The adapter preserves user values rather than silently changing casing.
The sorting input accepts the endpoint reference's single string rule or the guide's explicit `propertyName` with `ASCENDING` or `DESCENDING` direction.
Read property metadata to choose internal names, enumeration values and valid write fields.

## Explicit writes and partial outcomes

```ts
await service.capability("hubspot", "hubspot.objects.update", {
  objectType: "contacts",
  objectId: "123",
  properties: { firstname: "Updated", phone: "" },
});
```

Property values are strings, as documented by the object APIs.
The provider validates required fields, object-specific constraints, pipeline stages, property permissions and account capabilities.
PATCH leaves omitted properties unchanged; an explicit empty string clears a property when the provider supports it.
The response retains the confirmed object ID and native fields.
An uncertain transport outcome must be reconciled before a possible create is resubmitted.

Association reads use one bounded [batch-read request](https://developers.hubspot.com/docs/api-reference/latest/crm/associations/associate-records/batch/get-associations), locally capped to 100 source IDs even though the upstream read endpoint supports 1000.
Each `inputs` item accepts its own native `after` cursor for subsequent association pages.
The native `PENDING`, `PROCESSING`, `CANCELED` or `COMPLETE` status, successful results, error entries and error counts are retained, including HTTP 207 responses.
Inspect status and per-item errors before claiming every source was retrieved; an HTTP 2xx status alone does not establish complete success.
The operation does not retry failed sources, poll asynchronously or discard confirmed results after another source fails.

## Limits and verification

HubSpot search is limited to five requests per second per account, while other API limits vary by app, account and subscription under the [usage guidelines](https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines).
A 429 becomes `hubspot-rate-limited` with a validated integer wait hint when the provider supplies one.
The package does not retry or add a scheduler.
HTTP failures become `hubspot-http-error` without reflecting raw provider diagnostic messages.
Unexpected or oversized JSON becomes `hubspot-invalid-response` or `hubspot-response-too-large`; named responses are capped at 8 MiB.
Provider-side credential and account permissions remain authoritative.

Focused tests verify both templates, OAuth expiry and invalid-grant mapping, fixed current-version paths, exact input enums, cursor rules, search limits, query encoding, object write payloads, native property options, partial association results and safe failures without business replay.
No live HubSpot credential, authenticated call or mutation was used for verification.
