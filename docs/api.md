# API

All routes are under the service's public origin.
JSON routes accept and return `application/json`, and errors use the [error shape](contracts.md#errors).
Authenticated app and CLI routes take `Tableau-Service-Authorization: Bearer <token>`.
Data App API routes use `Access-Control-Allow-Origin: *` for every origin, including `Origin: null`, without origin reflection or `Access-Control-Allow-Credentials`.
Preflight echoes the requested method and headers with a ten-minute max age and allows requested private network access.
Responses expose every readable response header.
Cookie-authenticated admin routes are same-origin only and do not enable credentialed cross-origin admin CORS.
Every Data App API call uses `credentials: "omit"`, including app sign-in redemption and session restore.
First-party cookies remain confined to top-level service pages and the same-origin operator API.
Responses other than native streams carry a no-store cache policy and `X-Content-Type-Options: nosniff`.
Every API response carries the fixed [HSTS policy](operations.md#https-response-policy), `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`.
Pages are top-level service windows that read the sign-in cookie; they are served with no-store, no-referrer and a restrictive content security policy.

Protected viewer and operator requests require [service admission](identity.md#service-admission) in addition to the grants listed below.
Missing or expired authentication returns `401 sign-in-required`.
A policy refusal returns `403 admission-denied` and an unavailable decision returns `503 admission-unavailable`.
Public discovery, sign-in entry points and health checks reveal no policy or membership details.
Provider event deliveries and external Job callbacks use their own verification.

## Discovery and release assets

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/discovery` | Optional bearer | HTTP surface | Read CLI and base SDK bootstrap anonymously. A valid bearer adds release metadata and authorized installation details. |
| `GET /v1/tools/tdas-cli.tgz` | None | HTTP surface | Download the CLI archive identified by discovery. |
| `GET /v1/tools/sdk/index.js` and `GET /v1/tools/sdk/index.d.ts` | None | HTTP surface | Download the base browser SDK and its public types. |
| `GET /v1/tools/sdk/storage.js` and `GET /v1/tools/sdk/storage.d.ts` | None | HTTP surface | Download the optional Storage module with GraphQL and Files, and its public types. |
| `GET /v1/tools/sdk/files.d.ts` | None | HTTP surface | Download the Files types imported by the Storage declaration. |
| `GET /v1/tools/contracts/operator.d.ts` | None | HTTP surface | Fetch the declaration used by the SDK's credential input type. |
| `GET /v1/tools/example/index.html` | None | HTTP surface | Open the browser SDK discovery example when `TOOLS_HTML_ENABLED=true`. |
| `GET /v1/tools/specification.html` | None | HTTP surface | Read the release's product and usage documentation when `TOOLS_HTML_ENABLED=true`. |
| `GET /v1/tools/providers/slack.html` | None | HTTP surface | Open the Slack reference page when `TOOLS_HTML_ENABLED=true`, then sign in to browse its index. |
| `GET /v1/tools/providers/slack-reference.js` and `GET /v1/tools/providers/slack-reference.css` | None | HTTP surface | Load the Slack reference script and stylesheet when `TOOLS_HTML_ENABLED=true`. |
| `GET /v1/tools/providers/index.json` | App or operator bearer | HTTP surface | Browse released provider packages, named operations and their connection requirements. |
| `GET /v1/tools/providers/slack.json` | App or operator bearer | HTTP surface | Download the release's Slack method and event index with named operation coverage. |

Anonymous discovery returns only `cli` and `links` for pre-login setup.
`cli` contains `href`, `bytes`, `sha256`, `nodeRange`, `prerequisites` and `install`, with the stable archive URL `/v1/tools/tdas-cli.tgz` and install filename `tdas-cli.tgz`.
Its `links` include `sdk`, `sdkTypes` and `sdkContractTypes`.
When HTML is explicitly enabled, those links also include `sdkExample`, `documentation`, `viewerSignIn` and `operatorSignIn`.
Anonymous discovery contains no release version, provider or service inventory, optional service state, supported modes or asset digest map.
Cookies never select an authenticated discovery view.

Authenticated discovery additionally includes `discoveryVersion`, `apiMajor`, `serverVersion`, `supported`, `cli.version`, `assetSha256` and the authorized installation view.
Its links also name `storageSdk`, `storageSdkTypes`, `filesSdkTypes`, `providerCatalog` and `slackCapabilities`, plus `slackReference` when HTML is enabled.
Mounted public service entry points can appear in its `publicServices` field.
The server validates the versioned archive and its manifest internally, but serves the public CLI download under the stable name.

`TOOLS_HTML_ENABLED` defaults to `false`.
In that mode the three HTML pages and the Slack reference script and style return 404, and the release may omit their files.
Discovery omits HTML links and hashes, omits a service `contractHref` that points into the documentation, and serves the provider catalog without its `guide` and `reference` links.
Set `TOOLS_HTML_ENABLED=true` to serve the optional pages and assets.
This setting leaves first-party sign-in, OIDC, the console setting, public SDK assets and the CLI download independent.
Both JSON indexes require an app or operator bearer in either HTML mode, with the same admission and current operator checks as authenticated discovery and no cookie fallback.
They return `Vary: Tableau-Service-Authorization` and `Cache-Control: private, no-store`.
The optional Slack reference page uses a click to sign in, loads its index through the signed-in SDK, supports retry after a failed load and downloads only the already authorized JSON bytes.

A browser app bearer sees visible definitions and native links, caller connection readiness, attached operations with typed contracts and relevant service actions.
An operator bearer sees the installed package versions, safe definitions, attachment states, available presets and deployed service states.
The service checks current operator membership.
A malformed, expired or revoked bearer receives 401, and a removed operator with a live bearer receives 403.
Authenticated discovery is private and no-store.
Authenticated discovery can require Tableau group verification but does not establish or probe a provider connection.

## App sign-in

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `POST /v1/app-sign-ins` | None | Identity | Start an app sign-in with app ID, attribution and proof hash; the viewer CLI also supplies a loopback destination and state. |
| `GET /sign-in/{transactionId}` | Cookie | Identity | Sign in with Tableau if needed, then complete through the SDK opener or return a one-time code and state to the viewer CLI loopback. |
| `POST /sign-in/{transactionId}` | Cookie | Identity | Issues the completion code and posts it to the opener. |
| `POST /v1/app-sign-ins/{transactionId}/redeem` | Completion code and proof | Identity | Accept `{code, proof}` and return `{bearer, restoreToken, session}` without cookies. |
| `POST /v1/session/restore` | Explicit restore token | Identity | Accept `{restoreToken, appId, attribution?}` and return `{bearer, session}` without cookies. |
| `GET /v1/session` | Bearer | Identity | Current identity, app ID and expiry. |

Restore has no ambient cookie fallback.
With a valid app declaration, a missing, malformed, unknown, expired or revoked token returns `401 sign-in-required`.
Admission can return `403 admission-denied` or `503 admission-unavailable`.
The [SDK restore contract](identity.md#restore) describes token retention, errors and retry behavior.

## Tableau sign-in

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /tableau/sign-in` | None | Identity | Start Tableau sign-in for a page flow; shows a pod chooser when there are several deployments, then redirects to Tableau. |
| `GET /tableau/client.json` | None | Identity | The service's OAuth client metadata document; its URL is the client ID. |
| `GET /tableau/callback` | Transaction cookie | Identity | Tableau's redirect; sets the sign-in cookie. |
| `GET /tableau/signed-in` | Cookie | Identity | Confirms the sign-in when no other page asked for it. |

## Operator sign-in

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /operator-sign-in` | Cookie | Identity | Operator consent page, opened by the CLI with its loopback `redirect_uri`, `code_challenge` and `state`, or by a browser tool with `mode=popup`. |
| `POST /operator-sign-in` | Cookie and consent token | Identity | Approve or deny; on approval issues a one-time code to the loopback address or the opener. |
| `POST /v1/operator-sign-ins/token` | Code and verifier | Identity | Redeem the one-time code for an operator bearer. |

## Definitions and connections for apps

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/definitions` | Bearer | Connections | Definitions the identity's site may use, with ownership, setup options, the caller's connection status and account. |
| `POST /v1/definitions/{id}/connect` | Bearer | Connections | Start OAuth connect for a personal definition; returns `{kind:"redirect",transactionId,url,expiresAt}`. A shared definition answers `shared-definition` with status 409. |
| `GET /connect/{transactionId}` | Cookie | Connections | Connect page; requires the transaction's identity and redirects to the provider. |
| `GET /v1/oauth/callback` | Cookie and `state` | Connections | The one provider OAuth callback; requires a sign-in session for the connecting identity. Not a CORS route. |
| `PUT /v1/definitions/{id}/credential` | Bearer | Connections | Validate and seal a typed personal credential, such as a token, key pair or Tableau PAT, or apply a configured JSON import. |
| `DELETE /v1/definitions/{id}/connection` | Bearer | Connections | Disconnect the caller's personal connection. |

A successful personal credential write returns `{definition}` with the definition and connection state captured when the credential commits.
Optional account lookup may enrich that exact saved connection.
Later edits, disconnects or replacement credentials do not change the committed result.
Read `GET /v1/definitions` for current availability and connection state.

## Native routing and capabilities

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `ANY /v1/native/{definitionId}` and `ANY /v1/native/{definitionId}/{path}` | Bearer | Router | Forward a native request. |
| `POST /v1/capabilities/{definitionId}/{name}` | Bearer | Router | Call a named operation attached to this definition with `{"input": ...}` and receive `{"result": ...}`. |

## Jobs

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `POST /v1/jobs` | App bearer | Jobs | Submit with handler, definition ID, input and submission key; 201 when created, 200 when the key already names the Job. |
| `GET /v1/jobs` | Bearer | Jobs | List the caller's Jobs with `state` and `limit`; pass the last returned Job ID as `before` for the next page. |
| `GET /v1/jobs/{id}` | Bearer | Jobs | Read a Job. |
| `GET /v1/jobs/{id}/result` | Bearer | Jobs | Read a Job's result. |
| `POST /v1/jobs/{id}/cancel` | Bearer | Jobs | Cancel. |
| `POST /v1/jobs/callbacks/{id}` | Callback verifier as bearer | Jobs | External task callback; answered with 202. |

## Events

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/events/stream?definitions=a,b` | App bearer | Events | Server-sent event stream. |
| `POST /v1/events/ingest/{definitionId}` | Source verification | Events | Provider event delivery. |

With events off, the stream uses the ordinary `404 not-found` response (`{"error":{"code":"not-found","message":"No such route"}}`), and ingestion retains `404 events-off`.
With events enabled, a Redis outage produces loss indications on streams and preserves ingestion acknowledgment behavior.
A stopping replica can refuse a new stream with `503 service-stopping`.

## Operator API

Every operator route needs a current operator session, carried as a CLI bearer or the protected same-origin console cookie; app and restored bearers are refused.
Cookie mutations additionally require exact Origin and X-TDAS-CSRF as described in [console](console.md).
The CLI and console share this API with other operator tools.

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/admin/definitions` | Operator | Connections | List definitions, including disabled and retired. |
| `GET /v1/admin/definitions/{id}` | Operator | Connections | Read one definition. |
| `POST /v1/admin/definitions` | Operator | Connections | Create a definition. |
| `PATCH /v1/admin/definitions/{id}` | Operator | Connections | Change in place; refuses fields that need a redefinition. |
| `PUT /v1/admin/definitions/{id}` | Operator | Connections | Redefine; returns the new generation and the number of connections ended. |
| `POST /v1/admin/definitions/{id}/retire` | Operator | Connections | Retire. |
| `PUT /v1/admin/definitions/{id}/secrets` | Operator | Connections | Atomically set/clear application secrets or a shared connection credential using expectedVersion; omission preserves a value. |
| `POST /v1/admin/definitions/{id}/connect` | Operator | Connections | Connect a shared definition: authorization_code returns `{kind:"redirect",transactionId,url,expiresAt}` for browser setup; client_credentials returns `{kind:"connected",definitionId,connectionId}` after local authorization, with exchange deferred until checkout. A personal definition answers `personal-definition` with status 409. |
| `GET /v1/admin/connections` | Operator | Connections | List connections newest first, filtered by `definition` and `status`, with `limit` (default 100, maximum 1000) and `before` set to the last connection ID from the previous page. Each personal connection includes its owner record ID and `ownerIdentity` with Tableau deployment, site and user IDs plus site content URL and username. Shared owners are null. |
| `DELETE /v1/admin/connections/{connectionId}` | Operator | Connections | Disconnect any connection. |
| `GET`, `POST`, `PATCH`, `DELETE /v1/admin/sites` | Operator | Identity | Manage trusted sites; `PATCH` sets `enabled` and `DELETE` takes `id`. |
| `GET`, `POST`, `DELETE /v1/admin/operators` | Operator | Identity | Manage operators; `DELETE` takes `id`. |
| `GET /v1/admin/apps` | Operator | Identity | App registry. |
| `POST /v1/admin/identities/{deploymentId:siteId:userId}/revoke-sessions` | Operator | Identity | End every session for an identity. |
| `GET /v1/admin/jobs` and `POST /v1/admin/jobs/{id}/cancel` | Operator | Jobs | Every Job. |
| `GET /v1/admin/audit` | Operator | Persistence | Audit log, paged with limit and before, filtered by action and definition. |
| `GET /v1/admin/packages` | Operator | Provider packages | List installed provider packages and versions. |
| `GET /v1/admin/provider-operations` | Operator | Provider packages | Search installed operations across packages with `q` and `limit` (default 25, maximum 100), then pass `nextAfter` as `after` for the next page. |
| `GET /v1/admin/packages/{id}/operations?q=terms` | Operator | Provider packages | Find compact summaries by name or description. All whitespace-separated search terms must match. Omit the query to list the package. |
| `GET /v1/admin/packages/{id}/operations/{name}` | Operator | Provider packages | Read one fully qualified operation contract from the specified package. |
| `GET /v1/admin/catalog/{id}` | Operator | Catalog | Fetch the selected connection template and its definition defaults. |
| `GET /v1/admin/packages/{id}` | Operator | Provider packages | Inspect the installed package's operation contracts, examples, options and definition requirements before binding. |
| `GET /v1/admin/catalog` | Operator | Catalog | Repository data templates for independent definitions. |
| `GET /v1/admin/session` | Operator | Identity | Safe operator display, expiry and session-bound CSRF token. |
| `POST /v1/admin/session/logout` | Operator | Identity | Revoke the operator session and expire its cookie. |
| `GET /v1/admin/status` | Operator | Operations | Safe process/dependency/state observations. |
| `GET /v1/admin/metrics` | Operator | Operations | Bounded minute aggregates filtered by from, to and definition. |

## Console

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /console` | None for shell | HTTP surface | Load the optional console shell, which checks the operator session before displaying installation data. |
| `GET /console/` | None | HTTP surface | Redirect to the canonical console URL. |
| `GET /console/assets/index.js` and `GET /console/assets/index.css` | None | HTTP surface | Fixed locally bundled assets, only when the console is enabled. |
| `GET /operator-sign-in?mode=console` | Sign-in cookie and operator grant | Identity | Existing Tableau/consent flow with a fixed console return. |

## Operator write and response rules

Create/PATCH/PUT accept write-only secrets and shared credential fields through the connections owner.
PATCH, PUT, retire and dedicated secret writes require expectedVersion; a stale safe version returns 409 definition-conflict.
A PATCH containing only `operations` leaves the definition version, installation revision and update audit unchanged when the normalized bindings already match the saved map.
Secret-management routes reject query input and never echo submitted fields.
Definitions use the definitions/definition wrappers and safe metadata in [contracts](contracts.md).
Redefinition additionally returns generation and connectionsEnded; retirement returns connectionsEnded.
Catalog returns templates, audit returns entries, and status/metrics use the exact [observation contracts](metrics.md).

## Health

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /health/live` | None | HTTP surface | Process is up. |
| `GET /health/ready` | None | HTTP surface | Empty body with 200 when the database answers, the schema is current and, with events on, the event bus is connected. Empty body with 503 otherwise. |

Public readiness returns no check names or dependency details.
The internal worker listener serves the same two paths on `WORKER_HEALTH_PORT` and retains its detailed database and recent-maintenance checks.
Other methods answer 405.
Operators can read protected observations through `GET /v1/admin/status`.

## Storage routes

Storage uses the admitted Tableau identity and the workspace grant.
Enabling creation on a site allows every admitted user there to request a workspace.
For automated provisioning, the worker checks the original requester before preparing new logins and the API rechecks the creator on activation.
To restart a canceled or expired creation after cleanup, copy `error.restartGeneration` from the 409 response into the create request as `restartGeneration`.
The response to a workspace detail request includes the actions available to that caller.
See [Relational Storage](storage.md#http-reference) for request bodies, response fields and CLI examples.

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/storage/workspaces` | Bearer | Relational Storage | List accessible workspaces. |
| `POST /v1/storage/workspaces` | Bearer, creation enabled on site for new requests | Relational Storage | Create or resume with the same `creationKey`, label and attribution (202 with `request` while pending, 200 with `workspace` when ready). |
| `GET /v1/storage/workspaces/{id}` | Bearer, workspace access | Relational Storage | Read state, revision and action links, with data role names and sharing details for the owner. |
| `PATCH /v1/storage/workspaces/{id}` | Bearer, workspace owner | Relational Storage | Rename, archive or reactivate a workspace. |
| `POST /v1/storage/workspaces/{id}/migrations` | Bearer, workspace owner | Relational Storage | Apply versioned SQL against an expected predecessor revision. |
| `POST /v1/storage/workspaces/{id}/query` | Bearer, workspace owner | Relational Storage | Explore the model with a read-only SQL statement and optional bound values. |
| `GET /v1/storage/workspaces/{id}/identities` | Bearer, workspace owner | Relational Storage | Resolve a previously verified home-site user by exact `username`. |
| `PUT /v1/storage/workspaces/{id}/access` | Bearer, workspace owner | Relational Storage | Replace site and named-user grants with the expected access version. |
| `GET /v1/storage/workspaces/{id}/schema` | Bearer, workspace access | Relational Storage | Export the caller's GraphQL schema and revision, or use `?view=model` for owner-only model inspection. |
| `POST /v1/storage/workspaces/{id}/graphql` | Bearer, workspace access | Relational Storage | Execute a GraphQL document using the caller's data role and row policies. |

For automatic enrollment, wait the number of seconds in `Retry-After` and repeat the authenticated create request to activate the workspace when ready.
For canceled or expired requests, follow [Resume creation](storage.md#resume-creation).

## Storage administration

The operator guard applies to each route.
The database provisioning mode determines who creates the three PostgreSQL logins for each workspace.
For purge, send `{"confirm":"<id>"}` with the ID from the path.
For automated login actions, also send the integer `revision` of the operation reviewed in `automation.operations` from `GET /v1/admin/storage`.
A stale revision returns 409 and requires a new review.
An automated action returns 202 with `operation` and its status can be checked in `GET /v1/admin/storage`.

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/admin/storage` | Operator | Relational Storage | Read readiness, creator sites, workspaces, manual login requests and any automation status, including host checks, capacity and operations. |
| `PUT /v1/admin/storage/sites/{siteId}` | Operator | Relational Storage | Use the TDAS trusted-site record ID to enable creation or disable it and cancel pending requests while preserving existing workspace grants. |
| `GET /v1/admin/storage/workspaces/{id}/logins` | Operator, manual supplied logins | Relational Storage | Get the model, reader and editor login names for an enrollment request or an existing workspace. |
| `PUT /v1/admin/storage/workspaces/{id}/logins` | Operator, manual supplied logins | Relational Storage | Enroll or rotate the three host-provisioned passwords in one write-only request. |
| `POST /v1/admin/storage/workspaces/{id}/logins/rotate` | Operator, automation | Relational Storage | Schedule rotation of the workspace's managed logins. |
| `POST /v1/admin/storage/workspaces/{id}/logins/retry` | Operator, automation | Relational Storage | Resume a blocked or retrying operation after reconciling the previous outcome. |
| `POST /v1/admin/storage/workspaces/{id}/logins/cancel` | Operator, automation | Relational Storage | Cancel a pending creation request and schedule cleanup of owned logins. |
| `PATCH /v1/admin/storage/workspaces/{id}` | Operator | Relational Storage | Transfer ownership within the home site or set the workspace state to active, suspended or retired. |
| `DELETE /v1/admin/storage/workspaces/{id}` | Operator | Relational Storage | Purge a retired workspace and inspect `cleanupPending` for automated login removal or `loginsToRemove` for manual cleanup. |

## Files routes

Files uses the active Storage workspace's grants for bucket and object operations.
A reader can list, download and sign, and an editor or owner can also create buckets, upload and remove objects.
See [Files](files.md#http-routes) for request bodies and upload options.

| Method and path | Auth | Owner | Purpose |
| --- | --- | --- | --- |
| `GET /v1/storage/workspaces/{id}/files/buckets` | Bearer, workspace access | Files | List the workspace's logical buckets. |
| `POST /v1/storage/workspaces/{id}/files/buckets` | Bearer, edit or owner | Files | Create a logical bucket by name. |
| `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/objects` | Bearer, edit or owner | Files | Upload bytes to the object named by `path`, optionally replacing an existing object with `upsert=true`. |
| `GET /v1/storage/workspaces/{id}/files/buckets/{bucket}/objects` | Bearer, workspace access | Files | Stream the object named by `path` through TDAS with its stored media type. |
| `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/list` | Bearer, workspace access | Files | List objects and folders by prefix, with search, limit and offset. |
| `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/remove` | Bearer, edit or owner | Files | Remove the specified object paths. |
| `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/sign` | Bearer, workspace access | Files | Return a signed URL for one object with a lifetime of 1 through 604800 seconds. |
| `GET /v1/files/download/{recordId}` | Sealed `token`, plus an admitted sign-in cookie for navigation or viewer bearer for direct reads in restricted mode | Files | Redeem a [signed download link](files.md#signed-download-links) for one attachment without a workspace grant. |
| `GET /v1/admin/files` | Operator | Files | Read the diagnostic when invalid Files settings or unavailable Storage configuration prevents Files workspace routes from mounting. |
