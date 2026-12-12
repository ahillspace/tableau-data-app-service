# Flows

End-to-end sequences across components.
Each step names its owner; detail lives in the linked component document.

## First use of a Data App

1. On a viewer click, the SDK opens a blank sign-in window synchronously, then creates the proof and calls `POST /v1/app-sign-ins` (Identity).
2. The popup navigates to the returned URL with `GET /sign-in/{transactionId}` (Identity).
3. If there is no valid sign-in cookie, the popup redirects to Tableau and the viewer signs in (Identity, Tableau).
4. The popup follows the callback redirect to `GET /tableau/callback`, which checks the verified identity, site trust and installation access before setting the sign-in cookie (Identity).
5. The popup page checks that it has an opener and submits `POST /sign-in/{transactionId}` so the service issues a completion code (Identity).
6. The popup posts the completion code to the SDK and closes (SDK).
7. The SDK calls `POST /v1/app-sign-ins/{transactionId}/redeem` with the completion code, its proof and omitted credentials, then receives the bearer, restore token and session for this Service instance (Identity).
8. The SDK keeps the bearer in memory and attempts a bounded encrypted token save where browser storage works before sign-in resolves (SDK).
9. The app calls `service.definitions()` using `GET /v1/definitions` after showing the selected account, and shows the definitions it chooses (Connections).

See [app sign-in](identity.md#app-sign-in).

## Restrict access to a Tableau group

1. The host owner sets the policy and the connected app credentials for the site, stops serving roles and runs `admission-activate --verify-groups <file>` (Identity).
2. For each group-enabled site, the command opens separate Tableau sessions for a known member and nonmember and checks the results from the configured data source (Identity, Tableau).
3. After every check passes, Identity records the active revision in core Postgres and invalidates earlier group decisions (Identity).
4. API and worker replicas resume only with matching settings and check current access before protected work (Identity).
5. For a viewer who needs a group check, Identity reuses a decision for up to five minutes and asks Tableau again when it expires (Identity, Tableau).

See [service admission](identity.md#service-admission).

## Return visit

1. On startup, the app calls `service.restore()` and a fresh Service tries its saved encrypted token within the current browser storage scope, normalized TDAS origin and app ID (SDK).
2. With a saved or in-memory token, the SDK sends it with its app declaration and omitted credentials to `POST /v1/session/restore` (Identity).
3. Identity checks the token, sign-in session, expiry, revocation, site trust, service admission and [app location](identity.md#verify-app-location) before returning a bearer without a prompt (Identity).
4. On success, the app shows the selected account before enabling protected actions (SDK).
5. With no usable token, or on HTTP 401 or 403, restore resolves `false` and the app offers a direct sign-in click.
   An admission denial still requires access to be corrected (SDK).
6. Availability, transport and malformed-response failures reject, and the app offers retry (SDK).

A normal same-tab reload or replacement Service can use the saved token.
Opaque frames, unavailable storage and independent tabs start without one, though a window opened from another tab may initially inherit a sessionStorage copy.
A Service that already selected a token never loads another viewer from storage.
Local sign-out clears active credentials and pending work but retains restore ability.
See [SDK behavior](events-sdk.md#behavior) for storage boundaries and account-aware request replay.

## Shared provider call

1. App calls `service.fetch("crm", "/v2/contacts", …)` (SDK).
2. `/v1/native/crm/v2/contacts` authenticates the bearer (Identity).
3. Checkout finds the shared connection, checks the site is in the audience, and refreshes if needed (Connections).
4. The router places the token, checks the destination at socket time and streams the request and response (Router).
5. SDK returns the native `Response` to the app (SDK).

## Personal OAuth connection

1. Viewer clicks connect; the SDK calls `POST /v1/definitions/{id}/connect` and opens `/connect/{transactionId}` (Connections).
2. The page checks the sign-in cookie identity matches and redirects to the provider (Connections).
3. The provider redirects to `/v1/oauth/callback`; the service checks the sign-in cookie again, exchanges the code, checks the generation and seals the token (Connections).
4. The page tells the opener and closes; the app calls the provider as the viewer (Connections).

## Add a provider

1. Operator runs `tdas definitions create` with a definition file; the CLI calls `POST /v1/admin/definitions` (Connections).
2. The service validates every field, stores the definition and bumps the revision (Connections).
3. The operator runs tdas definitions secret with piped input, a file or a hidden prompt; the shared API validates, seals and stores the value and returns metadata only (Connections).
4. Every replica sees the new revision on its next checkout and loads the definition (Connections).

## Redefine a provider

1. Operator changes an endpoint with `tdas definitions redefine <id> <file.json>`; the CLI calls `PUT /v1/admin/definitions/{id}` (Connections).
2. After expectedVersion matches, one transaction increments the generation, disconnects old connections, deletes their credentials and bumps the revision (Connections).
3. Apps calling the definition get `not-connected` and offer reconnect; the definition ID is unchanged (Connections).

## Long-running work

1. App calls `service.jobs.submit(handler, input, { definition, key })`, naming the definition whose connection the Job uses; the Job is committed before the response (Jobs).
2. A worker claims it, rechecks the owner's admission, checks out the connection and runs the handler (Jobs, Identity, Connections, Router).
3. The handler issues a callback, starts an external task with its URL and verifier, and returns a wait; the Job releases its slot (Jobs).
4. The external system calls `/v1/jobs/callbacks/{id}` with the verifier; the handler can resume with the callback body only after the worker verifies current access (Jobs, Identity).
5. The viewer returns from any Data App and reads the result (Jobs).

## Live events

1. App opens `service.events.subscribe(["chat"], …)` (Events).
2. The provider posts to `/v1/events/ingest/chat`; the configured shared verifier checks original bytes and strips verification material and acknowledges (Events).
3. Each replica delivers the event from Redis to matching streams with a current access decision (Events, Identity).

## Operator CLI sign-in

1. `tdas login` listens on a loopback port and opens `/operator-sign-in` with its loopback address and PKCE challenge (Identity).
2. The operator signs in with Tableau if needed and approves operator access (Identity).
3. The service redirects to the loopback address with a one-time code; the CLI redeems it with its verifier and stores the operator bearer in the system credential store (Identity).

## Operator recovery

1. On the service host, `tdas-admin operators add --deployment <id> --site <content-url> --user <username>` writes an operator record and an audit entry (Identity).
2. That person signs in and the record binds to their IDs (Identity).

## Operator console

1. The operator opens /console and starts the fixed console sign-in, reusing Tableau verification and explicit operator consent (Identity).
2. Identity issues a protected operator cookie; the console reads GET /v1/admin/session for safe display and CSRF proof (Identity).
3. The Providers tab reads the shared API and posts mutations with the current version and CSRF header (Connections).
4. Status and analytics reads safe process observations and merged minute aggregates without becoming a native request dependency (Persistence).

## Credential rotation across replicas

1. An operator submits a write-only replacement with expectedVersion (Connections).
2. One transaction replaces the sealed material, advances its authority generation and invalidates derived credentials (Connections).
3. A concurrent old exchange fails its generation check instead of committing superseded material (Connections).
4. The next checkout obtains current authority on whichever API replica receives it (Connections).

## Find and call a named provider operation

1. An operator runs `tdas packages search` to search names and descriptions through `GET /v1/admin/provider-operations`, then inspects a match at `GET /v1/admin/packages/{id}/operations/{name}` (Provider packages).
2. The operator chooses a compatible definition and attaches the operation with `tdas definitions bind`, which sends its options and the definition's current version to `PATCH /v1/admin/definitions/{id}` (Connections).
3. The signed-in Data App reads `GET /v1/discovery` for its definition, the attached operation's state and typed input contract (HTTP surface, Connections).
4. For an available operation, the app calls `POST /v1/capabilities/{definitionId}/{name}` and receives the validated result or a service error (Router, Provider packages).

See [named operations](routing.md#capabilities).

## Create a workspace with automatic Heroku logins

1. The host owner configures the Storage add-on and runs `storage-init` before starting both roles (Relational Storage, Storage Postgres).
2. An operator enables creation on a trusted site, and the worker verifies the Heroku credential inventory (Relational Storage, Heroku).
3. An admitted author runs `tdas storage create --name Purchasing` and the CLI saves a creation key before sending `POST /v1/storage/workspaces` (Identity, Relational Storage).
4. Storage reserves three credential slots and returns HTTP 202 with a request ID and retry guidance (Relational Storage, Storage Postgres).
5. The worker checks the original author's admission before preparing the scoped logins, verifies them and seals the passwords (Identity, Relational Storage, Heroku, Sealing).
6. The CLI repeats the request with the same key and a valid viewer bearer, and the API checks access again before publishing one private workspace (Identity, Relational Storage, Storage Postgres).
7. If the author loses access before activation, the worker cancels the request and removes only credentials it can prove it owns (Relational Storage, Heroku).

See [Heroku setup and verification](heroku.md).

## Create a workspace with manually supplied logins

1. An operator enables workspace creation on the author's trusted site with `PUT /v1/admin/storage/sites/{siteId}` (Relational Storage).
2. The author signs in with `tdas login --viewer` and runs `tdas storage create --name Purchasing`; the CLI saves a creation key, then sends `POST /v1/storage/workspaces` and receives HTTP 202 with a request ID (Relational Storage).
3. The operator finds the request in `GET /v1/admin/storage`, reads its three required login names from `GET /v1/admin/storage/workspaces/{id}/logins` and provisions them on the database host (Relational Storage, Storage Postgres).
4. The operator pipes the three PostgreSQL URLs to `tdas storage set-logins <id>`; the CLI extracts the passwords and calls `PUT /v1/admin/storage/workspaces/{id}/logins`, where Storage verifies the logins and seals their passwords (Relational Storage, Sealing).
5. The author repeats the create command from the same directory with the original key, and Storage rechecks the logins and creates the private workspace (Relational Storage, Storage Postgres).
6. After the host rotates passwords, the operator uses the same enrollment command on the existing workspace to preserve its data and grants (Relational Storage).

See [host-supplied logins](storage.md#logins-supplied-by-the-database-host).

## Publish a workspace model and share its data

1. The owner submits a migration ID, predecessor revision and SQL to `POST /v1/storage/workspaces/{id}/migrations`, then exports the GraphQL contract from `GET /v1/storage/workspaces/{id}/schema` (Relational Storage, Storage Postgres).
2. The owner resolves a verified home-site user by name with `GET /v1/storage/workspaces/{id}/identities` and grants read or edit access with `PUT /v1/storage/workspaces/{id}/access` and the current sharing version (Relational Storage).
3. The viewer signs in to the Data App and opens the workspace; the SDK sends its GraphQL document and variables to `POST /v1/storage/workspaces/{id}/graphql` using the viewer's bearer (SDK, Relational Storage).
4. Storage runs the operation under the workspace data role with the viewer's identity available to PostgreSQL row policies and returns the result (Relational Storage, Storage Postgres).

See [Relational Storage](storage.md).

## Upload and share a workspace file

1. A workspace owner or editor creates a logical bucket with `POST /v1/storage/workspaces/{id}/files/buckets` and uploads bytes with `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/objects` (Files, Files backend).
2. A reader lists the folder with `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/list` and can download through `GET /v1/storage/workspaces/{id}/files/buckets/{bucket}/objects` with their bearer (Files).
3. To share the object, the reader submits its path and lifetime to `POST /v1/storage/workspaces/{id}/files/buckets/{bucket}/sign` and passes the returned URL to the recipient (Files).
4. The recipient opens the link on the TDAS origin and signs in if the installation requires admission and has no current session (Files, Identity).
5. TDAS verifies the object grant, expiry and current workspace state (Files, Sealing, Relational Storage).
6. TDAS streams the requested object from the backend as an attachment with its filename (Files, Files backend).

See [Files](files.md#http-routes).
