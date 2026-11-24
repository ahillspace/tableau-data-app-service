# Qlik Cloud REST metadata reporting

The `qlik-cloud` provider/preset reports REST metadata from one commercial Qlik Cloud tenant.
Replace the preset's inert tenant placeholder with the exact regional API base, such as `https://YOUR_TENANT.us.qlikcloud.com/api/v1`.
Bind each installed operation with the corresponding nonsecret `tenantOrigin` and exact `tenantId`, for example `{"tenantOrigin":"https://YOUR_TENANT.us.qlikcloud.com","tenantId":"ACTUAL_TENANT_ID"}`.
Custom domains, client-managed Qlik Sense hosts, government origins and arbitrary API bases are not accepted by this package.
The tenant ID is checked on collections/items/spaces responses; app attributes are tied to the fixed tenant origin and requested app ID because that REST envelope does not include a tenant ID.

Seal a dedicated least-privilege Qlik user's API key as a static Bearer credential.
API keys act with their owner's permissions, have a fixed operator-selected expiry, cannot be extended and do not support custom OAuth scopes.
Rotate by replacing the saved credential with a newly authorized key, then revoking the previous key in Qlik; this package neither creates nor revokes keys.
Current Qlik guidance controls key creation through Manage API keys permission rather than the retired Developer role/Enable API keys toggle.
A viewer's TDAS identity does not become a different Qlik user when a shared definition uses a single stored key.
Keep the definition audience aligned with the connected identity's accessible metadata.

The package deliberately does not default to OAuth M2M: Qlik documents M2M clients as having Tenant Admin authority, including broad tenant operations.
M2M/private-content bot scopes and impersonation are unnecessary for these read workflows and are not configured by this preset.
A separate reviewed OAuth client and least-privilege consent design would be needed before adding token acquisition here.
No browser session, embedded identity or OAuth token from another deployment is reused.

| Operation | Fixed tenant REST route |
| --- | --- |
| `qlik-cloud.collections.list/get` | `/api/v1/collections[/{id}]` |
| `qlik-cloud.items.list/get` | `/api/v1/items[/{id}]` |
| `qlik-cloud.spaces.list/get` | `/api/v1/spaces[/{id}]` |
| `qlik-cloud.apps.list` | `/api/v1/items?resourceType=app`; catalog records, not Engine objects. |
| `qlik-cloud.apps.get` | `/api/v1/apps/{id}`; projected app attributes. |

Collections retain identity/type/item count and lifecycle timestamps.
Items retain catalog and resource IDs/types, space and collection identities, favorite status and lifecycle timestamps.
Spaces retain identity/type and timestamps.
App attributes retain native reload/publication dates, encryption and section-access indicators, origin app ID and direct-query flag when supplied.
In Qlik Cloud, `attributes.published` indicates distribution from client-managed Qlik, while a nonempty `publishTime` indicates publication; do not treat those as the same flag.
The projections omit arbitrary links, thumbnails, owners/user names, custom attributes, permissions/action hints, connections and data credentials.
Collection item counts describe items visible to the connected identity, not a universal tenant total.

List input uses `limit` 1-100 (default 25) and an optional opaque `next` token from the previous result.
Each call returns one `data` page and normalized `next` or null.
The adapter verifies native next links against the exact origin/resource and expected limit, then extracts the token; it never follows or returns URLs.
Continue with the same operation and limit; app inventory retains its fixed `resourceType=app` filter.
A repeated token, cross-resource/cross-tenant link or unexpected query parameter fails explicitly.
Empty data with a next token is not completion, and no auto-pagination or aggregate-completeness guarantee is provided.
Every response is bounded to 8 MiB; safe HTTP 429 Retry-After seconds propagate without automatic replay.
Authentication/permission failures remain errors and do not trigger a different identity or scope escalation.

## REST inventory is not analytical query data

These operations inspect app/catalog/space metadata only.
Qlik Sense Engine uses a stateful JSON-RPC protocol over WebSocket for opening apps, selections, hypercubes and analytical object data.
This package does not open an Engine session, perform selections, evaluate expressions, export apps/data, retrieve scripts, reload apps or translate Engine calls into invented REST routes.
For charts and measures, use an explicitly authorized Qlik-supported Engine/embedding integration with its own session and section-access model.
A recent reload timestamp is metadata, not proof that a particular dashboard measure is fresh or complete.

Tests use synthetic tenant records and cover tenant/origin binding, all routes and projections, app filtering, publication distinctions, malicious pagination and permission/rate errors.
No real tenant, key or metadata was queried.
Sources: official [Collections](https://qlik.dev/apis/rest/collections/), [Items](https://qlik.dev/apis/rest/items/), [Apps](https://qlik.dev/apis/rest/apps/), and [Spaces](https://qlik.dev/apis/rest/spaces/) reference/OpenAPI schemas; [API trust boundaries](https://qlik.dev/manage/access-control/api-trust-boundaries/); [key rotation](https://qlik.dev/manage/oem/privacy-security/secrets-encryption/); [M2M authority](https://qlik.dev/authenticate/oauth/getting-started-oauth-m2m/); and [Engine JSON-RPC](https://qlik.dev/apis/json-rpc/qix/).
