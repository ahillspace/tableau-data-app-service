# Box content reporting

The Box package exposes twelve read-only operations through the fixed `https://api.box.com/2.0` origin.
It covers the connected user, root and other folders, file and version metadata, filtered search, metadata template definitions, collections and file comments.
Named operations do not return shared-link or preauthenticated download URLs, access tokens, preview links or structured collaborator email/login addresses.

## OAuth and enterprise access

Create a Box OAuth 2.0 application, configure its exact TDAS redirect URI and enable only the application scopes the intended integration needs.
Create a definition from the `box` template, set its client ID, store its client secret through the write-only operator API, and restrict its audience.
The template defaults to personal ownership and requests only `root_readonly`.
The developer-console application settings and the user's actual Box permissions still bound access.
No operation changes scopes, impersonates another user or adds a shared-link authentication context.

The template follows Box's [authorization-code flow](https://developer.box.com/guides/authentication/oauth2) with `https://account.box.com/api/oauth2/authorize` and form-encoded `https://api.box.com/oauth2/token` requests using `client_secret_post`.
TDAS seals the client secret, access token and refresh token and injects the bearer credential at checkout.
Credentials are never placed in named-operation inputs or returned to the Data App.
This package does not use developer tokens, JWT enterprise authentication, client-credentials grants or administrator impersonation.

The [scope guide](https://developer.box.com/guides/api-calls/permissions-and-errors/scopes) describes `root_readonly` as access to files and folders already available to the authenticated user.
Enterprise-wide search or metadata availability can require independent enterprise authorization, account roles, plan features or Box enablement.
Selecting `scope: "enterprise_content"` in a search request does not grant enterprise access.
The package does not request user/group administration scopes or silently fall back from an enterprise request to a different search scope.

## Access expiry, rotating refresh and cursors

Access tokens typically expire after one hour; the template maps the provider's `expires_in` for the actual expiry.
Box [refresh tokens](https://developer.box.com/guides/authentication/tokens/refresh) are single-use and valid for sixty days.
Every successful refresh invalidates the old refresh token and returns a replacement, which the existing serialized TDAS credential engine seals with the new access token.
The template requires the replacement refresh-token field in a successful token response.
It does not reuse subscription credentials or issue new grants through a reporting operation.

If a refresh token expires, is revoked, has already been consumed, or its replacement is lost after an uncertain exchange, reconnect the Box user.
Do not assume retrying the old single-use refresh token will recover the replacement.
`invalid_grant` is configured as a definitive rejected grant in the shared protocol engine.
A business HTTP 401 becomes `box-authentication-required`; it must not be treated as a reason to edit a paging marker.
A marker rejected by the content API is a separate request failure and does not renew OAuth access.
Pagination markers should not be retained long-term: Box documents that their internal implementation can change.

The template does not configure automatic remote token revocation because the current generic revocation mapping cannot supply Box's client-secret form parameter.
Local disconnect removes the TDAS credential; remove the app's authorization in Box when remote access must also end.

## Operations and projected results

| Operation | Behavior |
| --- | --- |
| `box.users.me` | Current user's ID, name, storage observations and enterprise identity; no login/email addresses. |
| `box.folders.get` | Folder metadata; use `folder_id: "0"` for the connected user's root folder. |
| `box.folders.items` | One marker page of file, folder and web-link identities in a folder. |
| `box.files.get` | File identity, size, timestamps, owner IDs/names, parent path and current version metadata. |
| `box.files.versions` | One offset page of previous file versions. |
| `box.files.version` | One explicit file version's metadata. |
| `box.search.query` | Filtered content search through the documented search endpoint. |
| `box.metadata-templates.list` | Global or current-enterprise template definitions with marker pagination. |
| `box.metadata-templates.get` | A template's schema, field definitions and enumeration options. |
| `box.collections.list` | User collections such as favorites. |
| `box.collections.items` | One offset page of collection item metadata. |
| `box.comments.list` | File comments with author IDs and names, excluding structured login addresses. |

Every operation returns `{ data, pagination }`.
Explicit output schemas project supported metadata and remove unlisted fields, including shared links, expiring embed links, download URLs and nested credential/address fields.
Web-link items retain their identity and name without returning their destination URL.
Comments and filenames remain user-authored business content rather than being scanned or rewritten.
The package does not expose metadata-instance values, collaboration administration, external user directories, binary content or file mutations.

## Marker and offset pagination

```ts
const page = await service.capability("box", "box.folders.items", {
  folder_id: "0",
  limit: 100,
});
```

Folder items always set `usemarker=true`; supply `pagination.nextMarker` as the next call's `marker` with the same folder and filters.
A null or empty provider `next_marker` ends that marker sequence.
Root-folder marker pagination does not support sorting, so sort/direction inputs are rejected for folder ID `0`.
Other folder sorts use the documented type-first behavior and selected secondary sort.
Metadata template lists also use marker pagination.

Versions, collections, collection items, comments and search use offset pagination.
The next offset is the returned `offset + limit`, not `offset + entries.length`, because a provider page may contain fewer entries than its limit.
The package locally caps offsets to 9999 and reports `pagination.offsetLimitReached: true` when a known continuation exceeds that cap.
Do not interpret that state as a complete inventory.
`total_count` is the provider's offset bound, not necessarily the exact number of visible entries.
Missing continuation metadata is not replaced with a guessed cursor or an invented total.
No operation automatically walks additional pages.

Box's [marker](https://developer.box.com/guides/api-calls/pagination/marker-based) and [offset](https://developer.box.com/guides/api-calls/pagination/offset-based) guides define these separate protocols.
Most exposed lists accept limits from 1-1000; search has a stricter 1-200 bound.
Live content changes can affect page membership, and a marker is not a durable snapshot or a credential.

## Filtered search

```ts
const page = await service.capability("box", "box.search.query", {
  query: '"Quarterly report"',
  ancestor_folder_ids: ["123"],
  file_extensions: ["pdf", "docx"],
  content_types: ["name", "description"],
  created_at_range: ["2026-01-01T00:00:00Z", ""],
  sort: "modified_at",
  direction: "DESC",
  limit: 100,
});
```

Search parameters include explicit ownership and ancestor IDs, content types, file extensions, time ranges, item types, trash state and search scope.
Array parameters use Box's documented comma encoding, and an empty bound in a time-range tuple leaves that range open.
The request keeps the user's query syntax without rewriting it or requesting recent shared links.
Box's [search reference](https://developer.box.com/reference/get-search) documents visibility and enterprise-specific restrictions.

## Native binary constraints

Binary downloads and uploads remain native workflows, not named reporting operations.
A download can return a redirect to a preauthenticated content URL; that URL carries access to content and is intentionally absent from named results.
TDAS does not follow redirects or forward the stored API credential to arbitrary returned hosts.
An app implementing downloads must handle that protocol deliberately without forwarding its TDAS bearer to an external content URL.
Uploads use Box's separate upload origin and multipart protocol, which are not authorized by the default `api.box.com/2.0` definition host.
No upload origin, wildcard destination or mutation scope is added automatically.

## Failures and verification

HTTP 429 becomes `box-rate-limited` with a validated integer `retryAfterSeconds` when supplied.
Other HTTP failures become `box-http-error` without reflecting raw error messages or token-bearing URLs.
Unexpected and oversized results become `box-invalid-response` or `box-response-too-large`; named JSON is capped at 8 MiB.
Reporting requests are never automatically retried, and an upstream outcome does not establish that replaying a separate credential exchange is safe.

Endpoint paths, parameters and pagination were verified against the official references for [user metadata](https://developer.box.com/reference/get-users-me), [folder items](https://developer.box.com/reference/get-folders-id-items), [files](https://developer.box.com/reference/get-files-id), [file versions](https://developer.box.com/reference/get-files-id-versions), [metadata templates](https://developer.box.com/reference/get-metadata-templates-enterprise), [collections](https://developer.box.com/reference/get-collections) and [comments](https://developer.box.com/reference/get-files-id-comments), and the [Box OpenAPI source](https://github.com/box/box-openapi).
Focused synthetic tests verify template installation, expiry and replacement-refresh mapping, fixed paths, marker/offset semantics, offset ceilings, search encoding, nested secret/link/address removal and failure behavior without replay.
No Box account, credential, authenticated call or live content was used for verification.
