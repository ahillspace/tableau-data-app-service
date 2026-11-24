# monday.com Work Management

`mondayProvider` exports six opt-in read operations from `src/extensions/monday/operations.ts`.
Use catalog template `monday` with a sealed personal V2 API token, then explicitly bind selected named operations.
The credential is the raw `Authorization` header value, matching monday.com's personal-token API protocol.
Personal tokens mirror the user's permissions and carry all upstream scopes; the installed named operations themselves are read-only.
Every request uses the fixed `https://api.monday.com/v2` endpoint and pins `API-Version: 2026-10`, the current stable version announced October 26, 2026.
No caller-provided GraphQL document, fragments, aliases, field selection, transport headers or endpoint is accepted.

| Operation | Purpose |
| --- | --- |
| `monday.boards.list` | Bounded board inventory by IDs, workspace, kind or state |
| `monday.boards.get` | Up to ten board identities, columns/settings and groups |
| `monday.items.get` | Up to 100 known item IDs, optional column projection |
| `monday.items.page` | First active-item page nested under a specific board |
| `monday.items.next-page` | Continue through the opaque returned cursor |
| `monday.workspaces.list` | Workspace inventory with membership/kind/state filters |

Item results retain string IDs, board/group identities, timestamps and ordered column values.
Raw `value` stays distinct from `text` and column `type`; monday JSON scalars commonly contain a serialized JSON string, which this package does not reinterpret or flatten.
Business column settings and values remain business data, including any business URLs entered into columns.
No assets, signed download URLs, item-email addresses, user profiles or arbitrary returned provider fields are selected.
Column definitions should be loaded once per board and joined by ID instead of redundantly fetched per item.
Items absent from an ID result are not automatically classified as deleted: permissions and provider filtering can also hide them.

Board/workspace pages default to 25 and are locally capped at 100; callers explicitly advance `page`.
There is no inferred total count or guaranteed next page for those lists.
Default board inventory can omit multi-level boards under the provider's default hierarchy policy; known board IDs remain usable.
A pre-migration main workspace can be absent from workspace inventory; `boards.list` accepts `workspace_ids: [null]` for that documented case.
Active-item pages are capped at 500, matching stable nested `items_page`; the larger root `items_page` is available only in the `2027-01` release candidate and is deliberately unused.
Cursors expire 60 minutes after the initial request and must be reused with the same connection/column selection.
Restart the first page and reconcile by stable item IDs after expiry.
No automatic traversal, hidden subitem expansion, snapshot guarantee or deletion feed is provided.

Every query includes native `complexity` budget/cost/reset fields.
The API also enforces daily/minute/concurrency and other limits according to plan and token type.
GraphQL errors may accompany HTTP 200 and confirmed partial data, so results explicitly report `success`, `partial` or `error` and retain the HTTP status.
Known error codes and field paths survive; raw provider messages and error data are replaced to avoid leaking diagnostic contents.
A safe integer retry hint is retained when provided by `Retry-After` or `extensions.retry_in_seconds`.
HTTP 429 uses `monday-rate-limited`; permission/transport errors use `monday-http-error` with upstream status.
Malformed or oversized JSON fails, with an 8 MiB response ceiling.
The package never retries or replays a request.

OAuth is intentionally outside this template's verified lifecycle.
The new OAuth 2.1 protocol requires S256 PKCE, JSON token requests and single-use rotating refresh tokens, and communicates token expiry through JWT `exp` rather than `expires_in`.
The existing TDAS token mapping does not extract JWT claims, so installing that protocol would incorrectly treat expiring credentials as having no known expiry.
The legacy non-expiring OAuth flow is documented by monday.com as legacy and is not newly installed here.
An OAuth lifecycle implementation requires explicit shared protocol support before offering a matching preset.
No mutations, automations, board lifecycle, file transport or external calls are installed.

Verification used the official public [versioned introspection schema](https://api.monday.com/v2/get_schema?version=2026-10) to validate every fixed query document, plus synthetic focused tests for installation, wire version/variables, column fidelity, pagination and GraphQL/HTTP failures.
No authenticated monday.com call was made.
Sources: [current stable version](https://developer.monday.com/api-reference/changelog/2026-10-is-now-the-current-api-version), [boards](https://developer.monday.com/api-reference/reference/boards), [items](https://developer.monday.com/api-reference/reference/items), [column values](https://developer.monday.com/api-reference/reference/column-values-v2), [cursor expiry](https://developer.monday.com/api-reference/reference/next-items-page), [workspaces](https://developer.monday.com/api-reference/reference/workspaces), [error handling](https://developer.monday.com/api-reference/docs/error-handling), [rate limits](https://developer.monday.com/api-reference/docs/rate-limits), and [OAuth migration](https://developer.monday.com/apps/docs/migrating-to-the-new-oauth-flow).
