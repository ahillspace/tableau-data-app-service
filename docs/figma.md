# Figma reporting

`figmaProvider` supplies eight read-only metadata/reporting operations on the fixed commercial REST origin `https://api.figma.com`.
This is Figma's documented public REST interface, not anonymous access, the Figma MCP server, a plugin runtime or Figma for Government.
Choose `figma-pat` for an explicitly scoped personal token in the sealed credential form; checkout places it in `X-Figma-Token`.
Choose `figma-oauth` for a confidential OAuth app with a registered TDAS redirect URI, configured client ID and sealed client secret.
OAuth business requests use `Authorization: Bearer`, not the PAT header.
Scopes do not override file sharing, team membership or product/plan authority.

The OAuth preset uses `https://www.figma.com/oauth`, form code exchange at `https://api.figma.com/v1/oauth/token` and the distinct refresh endpoint `https://api.figma.com/v1/oauth/refresh`, both with HTTP Basic client authentication.
It follows the documented confidential flow without PKCE; the existing service owns state and token custody.
Figma authorization codes expire after 30 seconds, so a delayed callback can fail even when the code is otherwise valid.
Figma documents one access token per user/app and invalidates the old token when refreshed; do not manage competing independent refresh processes for the same connection.
The broker uses returned access expiry and retains the refresh token when the refresh response omits it.
No live OAuth consent or refresh compatibility was tested.
Public OAuth apps require Figma review/approval; private apps are limited to their associated team/organization, and draft apps have narrower testing access.

The default OAuth preset requests only `file_metadata:read`, `file_versions:read`, `library_content:read` and `team_library_content:read`.
It does not request broad deprecated `files:read`, node content or restricted folder listing permission.
For `files.nodes`, deliberately add `file_content:read` to an appropriately authorized app/token.
For folder enumeration, request `folders:read` with a PAT or eligible private OAuth app.
Current Figma documentation explicitly excludes public OAuth apps from endpoints requiring `folders:read`; do not promise team/project inventory to public-app users.
The runtime connection compatibility check does not substitute for upstream scope, app-publication or plan checks.
Plan access tokens have a separate Organization/Enterprise lifecycle and are not a configured acquisition path in these presets.

Bind `teamId`, `folderId` or `fileKey` for the chosen operation in operator options.
A team ID is taken from the team page URL; the API does not provide general team-ID discovery here.
A file key comes from its Figma URL.
Each named operation fixes that resource before app input is accepted.
The current `/v2` folder APIs replace deprecated `/v1` projects APIs, with scopes renamed from `projects:read` to `folders:read`; the package uses the current folder routes and does not silently mix versions.
Folders can be nested, so top-level team folders are not a complete recursive inventory.

- `figma.teams.folders`: names/IDs and metadata for visible top-level team folders, using `/v2/teams/{teamId}/folders`.
- `figma.folders.subfolders`: one bound folder's direct subfolders, using `/v2/folders/{folderId}/folders`.
- `figma.folders.files`: direct file keys/names/modified times in one bound folder, without branch expansion or thumbnail URLs.
- `figma.files.metadata`: lightweight file metadata from `/v1/files/{fileKey}/meta`, including editor type, version and modified time without creator identities or file contents.
- `figma.files.versions`: one file version-history page with version ID, creation time and nullable label; descriptions and author profiles are omitted.
- `figma.teams.components`: one page of published team component metadata.
- `figma.files.components`: published component metadata for one bound file, without node trees, publisher profiles or thumbnails.
- `figma.files.nodes`: explicitly bounded structural metadata for up to ten operator-approved numeric node IDs in one file.

Folder/file lists and file component libraries have no documented pagination in the selected operations.
They are locally capped at 1,000 entries and fail above the bound rather than silently truncating or claiming completeness.
Version/team-component pages accept `page_size` 1-50 and one `before` or `after` direction.
Version IDs and returned URL cursor values retain their decimal strings without JavaScript integer rounding.
Team component cursor numbers must fit safe integer range before they are exposed as decimal strings.
Version pagination URLs are checked for the exact file path and origin, numeric cursor fields and absence of duplicate/unexpected parameters; URLs are not forwarded or automatically followed.
Returned `nextBefore` and `nextAfter` describe available directions, and each subsequent call remains explicit.
Missing cursors remain null.

Node reporting requires an operator `nodeIds` allowlist and caller depth 1-3 plus a total `maxNodes` 1-500, with optional immutable version selection.
Figma counts node depth relative to the requested node: depth 1 includes its immediate children.
The helper flattens only ID, name, type, visibility, parent ID and relative depth, retaining null entries for unavailable requested nodes.
It does not return characters/text, image URLs, fills, styles, arbitrary plugin data, geometry or component internals.
Missing/wrong node identities, malformed children, excess depth or excess total nodes fail explicitly; no truncated tree is labeled complete.
All response bodies also use the service's shared byte bound.

Rate budgets vary by endpoint tier, seat type and the plan/location of the resource, including very low monthly limits for some Starter/view-seat content reads.
A Full seat on another plan does not necessarily increase a requested file's budget.
The package does not poll, bypass limits or retry automatically; HTTP 429 retains the shared safe Retry-After hint.
Library analytics and variables have separate Enterprise prerequisites and are not implied by component metadata access.
Native definition routing and audiences remain separate authority controls and can expose more than these projections if configured broadly.

Sources: [authentication](https://developers.figma.com/docs/rest-api/authentication/), [OAuth code and refresh protocols](https://developers.figma.com/docs/rest-api/oauth-apps/), [granular scopes](https://developers.figma.com/docs/rest-api/scopes/), [folder migration and public-app restriction](https://developers.figma.com/docs/rest-api/folders-endpoints/), [file metadata and nodes](https://developers.figma.com/docs/rest-api/file-endpoints/), [rate budgets](https://developers.figma.com/docs/rest-api/rate-limits/), and [official REST OpenAPI](https://github.com/figma/rest-api-spec/blob/main/openapi/openapi.yaml).
Synthetic tests in `test/figma.test.ts` cover all eight routes, response projections, actual preset/registry checks, cursor precision and rejection, and node count/depth errors.
No production token, account, file or paid API call was accessed.
