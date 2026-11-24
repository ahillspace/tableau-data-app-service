# Dropbox metadata data operations

`dropboxProvider` exports seven opt-in read operations from `src/extensions/dropbox/operations.ts`.
Use catalog template `dropbox`, register one scoped Dropbox application and configure its app key/client ID, sealed client secret and exact TDAS callback URL.
Choose App Folder access when sufficient; Full Dropbox access is a separate operator choice in Dropbox's developer console.
The preset requests only `files.metadata.read` and offline authorization, uses server-side authorization-code exchange with form `client_secret_post`, and sends bearer credentials only through the sealed connection.
It accepts expiring access tokens with refresh tokens at initial authorization and permits refresh responses without a replacement refresh token.
TDAS keeps the existing refresh token in that documented case.
Access-token expiry comes from `expires_in`; tokens remain opaque and are never exposed to callers.
Refresh rejection requires reconnecting through authorization; no legacy long-lived token lifecycle is assumed.
Remote token revocation is not configured by this preset; revoke the app in Dropbox when required.

| Operation | Purpose |
| --- | --- |
| `dropbox.metadata.get` | File/folder metadata, optionally deleted metadata, by path/stable ID/revision |
| `dropbox.folders.list` | One folder or recursive metadata page, optional deleted/restorable entries |
| `dropbox.folders.continue` | Drain existing pages or retrieve later changes from a saved cursor |
| `dropbox.folders.latest-cursor` | Start tracking future changes without fetching current inventory |
| `dropbox.files.revisions` | Read historical file revision metadata and restorability |
| `dropbox.search.query`, `dropbox.search.continue` | Current search v2 and opaque continuation |

All calls are JSON RPC POSTs under the fixed `https://api.dropboxapi.com/2` origin.
Only the metadata API host is authorized by this template.
`content.dropboxapi.com` is for binary/content endpoints and `notify.dropboxapi.com` supports long polling; neither is used or authorized here.
No upload, download, export, thumbnail, temporary link, shared-link/password, restore, delete or other mutation is installed.
No binary response is buffered into a named result.
Metadata projections omit preview URLs, download/export links, lock-owner/contact information, sharing members and arbitrary provider fields.
Names and paths remain business metadata; a file name that resembles a URL is not a transport destination.

By default, calls use the connected user's default namespace.
An operator can install a separate operation binding with `namespaceId` to send a fixed `Dropbox-API-Path-Root` namespace header for an already authorized team space or namespace.
This option does not grant permission and cannot impersonate another user/admin.
Callers cannot supply path-root, account-selection or team-member headers; namespace-prefixed path selectors are deliberately omitted from named inputs.
Changing the namespace can change the meaning of paths and invalidates the assumed context of saved cursors.
A path-root error remains distinct from an expired access token or an invalidated change cursor.
Use a separate binding for each required namespace and keep cursors with their binding/connection identity.

Use the empty string `""` to list the root; `metadata.get` does not accept the root.
Absolute Dropbox paths and `id:` identifiers are payload values, never local filesystem or network paths.
`metadata.get` also accepts `rev:` references.
Returned stable file/folder IDs survive renames; `path_lower` is the useful canonical path key, while `path_display` is display text whose casing may be imperfect.
Deleted tombstones have a `.tag` of `deleted` and can lack an ID; do not invent one.
File `rev`, `server_modified`, size, content hash and optional restorability survive projection.
`client_modified` is user supplied and should not drive change detection.
Sizes outside exact JavaScript integer range fail instead of silently losing precision.

Folder page `limit` is 1-2000 and defaults locally to 100, but Dropbox documents it as approximate and can return slightly more entries.
Preserve order and process the native `entries`, `cursor` and `has_more` fields.
An empty page with `has_more: true` still requires continuation.
After draining `has_more`, retain the newest cursor and later call `folders.continue` to fetch changes.
For a complete initial tree, use recursive listing, request deleted metadata when needed and drain all pages before claiming completeness.
The latest-cursor operation deliberately skips historical inventory and cannot establish an existing-state baseline.

For recursive synchronization, apply file entries as replacements at their path, removing prior children when a file replaces another object.
Apply folder entries while keeping existing children, and propagate the projected `sharing_info.read_only` state when required by the consumer.
Apply deleted entries by removing that path and its descendants; ignore tombstones absent from the cache.
Save applied state and its continuation cursor together so interruption cannot skip changes.
On `dropbox-cursor-reset`, restart listing and reconcile a new baseline; never reinterpret an invalid cursor as an empty result.
Dropbox may not report casing-only path changes through continuation.
This package supplies the provider protocol; it does not own a durable sync cache or deletion/recovery state machine.

Revision pages support 1-100 entries and the native `has_more` flag.
In `path` mode, continue with the last returned revision as `before_rev`; that argument is rejected in `id` mode.
`is_deleted` can also mean the file moved and refers to the latest revision within the selected page window.
`is_restorable` is evidence, not a promise that a restore will succeed or be authorized; recovery is a separate explicitly authorized native write.

Search supports bounded query text, optional folder/filename/extension filters and up to 1000 results per page.
The current v2 routes can return at most 10,000 matches, are asynchronously indexed and can duplicate or omit entries across pages.
Search is not an authoritative inventory or deletion feed.
The deprecated deleted-file search status and legacy search endpoint are intentionally unavailable.
Search cursors are separate from folder/change cursors and must be returned to the operation that issued them.
No operation automatically traverses pages or replays requests.

Responses are bounded to 8 MiB and malformed or unexpected metadata fails closed.
Known route error tags are retained as safe diagnostic labels without raw provider messages or paths from errors.
`dropbox-cursor-reset`, `dropbox-path-root-error` and `dropbox-authentication-required` identify distinct recovery actions.
Other 409 route failures use `dropbox-route-error`; remaining HTTP failures preserve the upstream status through `dropbox-http-error`.
HTTP 429 returns `dropbox-rate-limited` and a safe integer `Retry-After` hint when supplied.
Serialize equivalent folder-list/continue calls for one user because Dropbox can rate-limit concurrent identical operations.
Do not assume a fixed per-token numeric rate limit or retry a failed request automatically.

Verification: six synthetic tests cover template and refresh mapping, exact origin/RPC payload/namespace, link projection, ordered tombstones, empty continuation pages, search wrapping, concrete revision shapes and distinct error paths.
No live Dropbox credentials, content or remote mutations were used.
Evidence: [official versioned Stone schema](https://github.com/dropbox/dropbox-api-spec/blob/4876d1a552f34e10a46e293aaf7e344c452af13d/files.stone), [OAuth guide](https://docs.dropboxapi.com/dropbox-api/docs/oauth), [authorization/token protocol](https://docs.dropboxapi.com/dropbox-api/docs/get-started/authorization), [error handling](https://docs.dropboxapi.com/dropbox-api/docs/error-handling), and [namespace/path-root modes](https://docs.dropboxapi.com/dropbox-api/docs/technical-reference/path-root-header-modes).
