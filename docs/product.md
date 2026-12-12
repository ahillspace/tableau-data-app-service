# Product

Tableau Data App Service is an authenticated router between Tableau Data Apps and the external APIs those apps use.
An operator installs it once.
From then on, operators add connection definitions at runtime, and Data App viewers sign in with Tableau and reach each connected provider's native API through the service.
The Data App owns its behavior.
The service owns identity, credential custody, routing and durable Jobs.
Installations can also enable live events, relational Storage workspaces and workspace-scoped Files.
The service secures what it holds and what it verifies.
It does not secure Data Apps, and it does not impose practices on how an app is built or what it does with the access it is given.

## Who uses it

- **Data App builders** write front-end Data Apps, often with an AI assistant, and call the service through a small browser SDK.
  They do not register apps, hold secrets or learn the service's internals.
- **Viewers** open a Data App inside Tableau, sign in with Tableau when asked, and connect their own provider accounts when a connection is personal.
- **Operators** run the installation.
  They manage trusted Tableau sites, connection definitions, shared connections and other operators.

## What it does

### Installation

- An installation is deployed once.
  Operators add, change and retire providers at runtime through the operator API, with no redeploy and no change to host configuration.
- One installation is one administrative boundary, and it may trust several Tableau sites.
- Client secrets, signing secrets and provider credentials are sealed in Postgres and never shown again.
  Operators enter them through write-only API fields, normal CLI input or the optional console.
  Reads expose only whether a value is set and when; logs and diagnostics never contain it.
  The host holds the sealing key and the credentials for its private database connections.
- Builders and operators can start with the service URL and read `GET /v1/discovery` for the compatible CLI download and browser SDK, with sign-in guidance when `TOOLS_HTML_ENABLED=true`.
  Signed-in callers learn the release versions, provider catalogs, installation resources and actions their existing Tableau grant can use.
  Optional HTML guides and examples require `TOOLS_HTML_ENABLED=true`, which is off by default.
- Operators run the installation with the `tdas` command-line tool, which calls the operator API.
  The optional console uses the same API and operator grant through a same-origin protected cookie.
  Other tools can use an operator bearer from the existing sign-in flow.
- The bootstrap configuration names the Tableau Cloud pods, the first trusted site and the first operator, and may set the public origin and the sign-in limit.
  Supply the JSON directly in `BOOTSTRAP` or set it to the path of a JSON file.
  Host settings select database connections, optional services and runtime limits.
- By default, every verified user on a trusted Tableau site can use the installation.
  The host can [restrict access](identity.md#service-admission) to named accounts and members of named groups on specific Tableau Cloud sites.
  The same decision covers builders, viewers and operators.
  Admitted users still need the appropriate operator grant, definition audience or workspace access for each resource.

### Connections

- Once a provider is connected, its native API is available to Data Apps through the service.
  The service does not gate requests by capability or scope.
- Definitions select a credential acquisition method from the shared [protocol engine](provider-protocol.md), including browser or machine OAuth, signed JWTs, Tableau site sign-in and static credentials.
  Grant acquisition, OAuth client authentication and native credential placement are separate.
- [Catalog templates](presets.md) prefill independent definitions, including token mappings, account lookup, revocation, JSON credential import and inbound verification.
  A provider that uses existing protocol features can use a data-only definition.
  Operators can optionally attach named operations from deployed provider packages to independent definitions.
- A connection definition is data with API hosts, typed protocol configuration, scopes, ownership, audience and an optional reauthorization interval.
  Application secrets and connection credentials have separate owners.
- Ownership mode is either **shared**, where an operator connects one account that the definition's audience uses, or **personal**, where each viewer connects their own account.
- A definition's audience is a set of trusted sites.
  Trusting a new site never widens an existing definition's audience.
- Display name, scopes, audience, reauthorization interval, enabled state, named operation bindings and secret values change in place.
  Secret rotation invalidates superseded derived credentials across replicas without redefining the provider.
  Ordinary edits and application secret writes never establish or renew machine connection authorization; operators use Connect for local setup or recovery, with token exchange deferred until use.
  Concurrent writes require the safe view version and fail on conflict.
- Every other change is a redefinition: it starts a new generation, disconnects every connection of the old generation and deletes its credentials.
  The definition ID stays the same, so Data Apps that refer to it keep working once users reconnect.
  A change to any endpoint or API host is always a redefinition, so a stored credential is never sent to a host it was not issued for.
- Retiring a definition disables it, disconnects every connection and keeps its history; its ID is never reused.
- Every replica picks up definition changes through one installation revision number in Postgres, checked at most once a second before a checkout.
- A failed operation on a personal connection never falls back to a shared connection.
- A Data App lists the definitions its viewer's site may use, with each one's ownership mode, how it can be set up and the viewer's connection status, and decides what setup, if any, to show.
- A Data App can send a typed owner credential, including a static token, signing credential or Tableau PAT, through the generic SDK interface.
  The service seals and stores it, and never returns it.
- One OAuth callback route serves every definition, keyed by the authorization `state`.

### Identity and operators

- The installation uses Tableau to verify identity.
  Optional Tableau reporting connections use separately configured site credentials.
- An identity is a Tableau deployment, a site and a user on that site, never a username alone.
  The same username on two sites is two identities, which can carry very different assurance, for example a password site and a single sign-on site.
- Every operator is named explicitly by site and user.
  No Tableau role, including site administrator, makes anyone an operator.
- Operator authority covers the whole installation and belongs to individuals only.
  There are no operator groups and no operator scopes per app or per site.
- Operators sign in through Tableau.
  The command-line tool signs in through a browser handoff to a loopback address, in the style of `gh auth login`.
- The bootstrap configuration names the first operator by site content URL and Tableau username.
  On that operator's first verified sign-in, the record binds to the site and user IDs Tableau returns, and the name is never matched again.
- The `tdas-admin operators add` command, run on the service host, restores access when every operator is locked out.
  It needs host access and no sign-in.

### Data Apps

- A Data App is recorded automatically the first time the service sees its app ID.
  There is no registration step.
- An app ID is a label the Data App declares.
  The service records it with the site and workbook the app declares and usage counts, as attribution.
  It is not access control.
- Data Apps run in the browser and cannot hold secrets, so no app secret exists.
- Tableau controls which extensions can run and which origins they may use.
  TDAS checks the signed-in identity, site trust, installation access and the resource's own permissions.
  A malicious Data App published on a trusted site is the site owner's responsibility.

### Sign-in and return visits

- First use starts sign-in explicitly from a viewer click.
  Its popup can reuse a valid first-party Tableau sign-in on the service origin without asking the viewer to enter Tableau credentials again.
- Tableau Cloud sign-in uses OAuth authorization code with PKCE against Tableau's sign-in service, validates the OpenID Connect response, then asks Tableau's REST API for the current session to obtain the site and user IDs.
- The service keeps a sign-in session as a first-party cookie on its own origin for top-level page flows.
  Data App API calls omit cookies, including sign-in redemption and restore.
- A new Tableau sign-in is required once the last one is more than seven days old.
  The limit is configurable, and restoring a session never moves it.
- The SDK keeps the active bearer in memory.
  Where browser storage works, it encrypts the private restore token in sessionStorage using a non-exportable browser key in IndexedDB.
  A normal same-tab reload or replacement Service can restore without a prompt while the token, sign-in session, trust and admission remain valid.
  Saved restore ability is scoped to the browser storage partition, app origin, normalized TDAS origin and app ID.
  Independent tabs start fresh, although a window opened from another tab may initially inherit a copy of its sessionStorage.
  Opaque frames and unavailable storage require an explicit sign-in click on a fresh page and retain in-memory renewal on the same Service.
  Local sign-out clears active credentials and pending work while retaining restore ability.
  See [SDK behavior](events-sdk.md#behavior) for storage boundaries and recovery.
- Interactive sign-in opens a popup from a viewer action, which returns a one-time completion code that the SDK redeems together with its proof.
  The proof is sent only to the service during redemption.
  Neither the bearer nor the restore token appears in a URL or a cross-window message.
- Restored and app sessions never carry operator authority; operator bearers come only from the operator sign-in page.
- The service requires an explicit restore token and never restores from ambient cookies.
  The token carries identity authority, not an app ID restriction.
  The declared app ID, site and workbook remain attribution.
- Data App API responses use wildcard CORS without origin reflection or `Access-Control-Allow-Credentials`, including for `Origin: null`.
  All Data App calls use `credentials: "omit"`.
  Cookie-authenticated operator requests remain same-origin only.

### Hosts

- The supported Data App hosts are Tableau Cloud and Tableau Desktop.
  Both use the Cloud identity adapter and the same service request paths.
  Live sign-in and return visits on both hosts remain [acceptance checks](verification.md#not-verified-live).
- Tableau Server is not a supported Data App host.
  An operator may configure an external Tableau Server reporting connection.

### Native routing

- A Data App sends the provider’s native method, path, query and body to an allowed destination and reads its status, errors and pagination.
  The router applies the definition’s credential placement, including any method or path restrictions, and filters [request and response headers](routing.md#what-the-router-changes).
- Native routing can reach credential-management endpoints if the definition and the upstream credential permit them.
- Authenticated native responses use `Cache-Control: private, no-store` so caches do not reuse provider data across viewers or selected hosts.
- Bodies stream in both directions with backpressure.
- The router sends each business request once.
  If TDAS rejects an expired bearer before forwarding, the SDK can restore the same identity and resubmit a replayable request once.
- Each definition names the HTTPS base URLs it may reach, including constrained patterns within the leftmost DNS label.
  A selected host is always concrete; the global host and regional wildcard are separate entries.
  Destinations are checked when each connection opens against private, loopback and metadata addresses, TLS is always verified, and redirects are returned to the app rather than followed.
  An operator may allow private addresses for a definition; metadata addresses are always refused.

### Independent services

- An installation can include a service that owns its own routes, dependencies and caller-specific actions.
  It uses the existing Tableau caller and operator grants and can operate before any provider is defined.
- A disabled service opens no dependency and exposes no service routes.
  An enabled service can report itself unavailable while unrelated routes continue to serve.

### Relational Storage

- An installation can enable a dedicated PostgreSQL database for relational data in Data Apps.
- All admitted members of a site enabled for creation can create private workspaces, each with its own PostgreSQL schema.
  On Heroku, the deployment owner can authorize the worker to prepare the database logins.
  The author signs in with Tableau and runs `tdas storage create` without joining the Heroku app.
- Builders write SQL migrations and use a generated GraphQL API with the existing Tableau session.
- Workspace owners share read or edit access with named people or the home site.
- Data access follows the verified Tableau identity, workspace grants and the author's PostgreSQL policies.
- Start with [Relational Storage](storage.md) to deploy the service, build a model and export its API contract.

### Files

- An installation with Relational Storage can enable workspace file objects on one S3-compatible bucket, Google Cloud Storage bucket or persistent local directory.
- Workspace readers can list, download and request expiring download links.
  Editors and owners can also create logical buckets, upload and remove objects.
  On a restricted installation, recipients need admission to use a TDAS link.
  The link grants access to that object alone.
- See [Files](files.md) for backend settings, SDK examples and download-link behavior.

### Jobs

- A Job is durable work that can continue after the page closes.
  The deployment must register a [Job handler](jobs.md#handlers) before an app can submit one.
- Job input and saved results are each capped at 100 MiB, and a Job's total runtime at 24 hours.
  Results are kept for seven days and finished-Job records for thirty days.
  Every cap and window is configurable.
- The Postgres Jobs table is the only queue for Jobs.
  Workers check the owner's current installation access before starting or resuming work.
- A caller supplies a submission key scoped to its owner identity and handler.
  Repeating the key with the same definition and input returns the existing record while it is retained.
- Jobs that wait on an external task store its ID and release their execution slot while waiting.
  Verified callbacks advance them.
- A finished-Job record outlives its result, so a repeated submission with the same key still returns the original Job, and a late reader learns the result expired instead of getting not-found.
- A Job is retried only when its handler declares retries, and an attempt whose outcome is unknown is replayed only when its handler declares replay safe.

### Events

- Live provider events are optional.
  An installation without events creates no Redis client and runs no event infrastructure.
- Events use Redis publish and subscribe for fan-out between replicas and server-sent events to the browser.
  Delivery is lossy, and clients are told when they may have missed events.
- A Redis failure affects events only.

### Operator console and observations

- The console is served at /console by the same API server and is disabled by default.
  It reuses Tableau sign-in, explicit operator consent and server-side operator checks.
- Providers is a searchable table with property side peeks, template/scratch creation, edits, secret rotation, shared connect and retirement.
- Status & analytics shows health, process heartbeat freshness, connections, Jobs, explicitly defined activity, native request aggregates and audit events.
- Postgres stores bounded minute snapshots; percentiles are computed from merged histogram counts across replicas.
  Metrics are best-effort operational estimates and never become a native-routing dependency.
- The UI distinguishes disabled, unavailable, stale and unknown observations and does not treat events disabled as a Redis outage.

### Operability

- One TypeScript codebase on Node with Fastify, Kysely and Postgres runs as API and worker roles that each scale to several replicas.
- A rejected configuration or definition names every field that failed and why, without printing any secret value.
- Database connections use TLS with a verified certificate.
- The test harness starts local Postgres and Redis processes.
  The repository CI runs the suite on Linux.
- The build enforces a 15 KiB limit on the minified base browser SDK and builds the optional Storage module separately.

## Viewer and operator journeys

| Journey | What happens |
| --- | --- |
| First use | A viewer opens a Data App, clicks sign in, and signs in with Tableau in the popup. |
| Return visit | The app tries restore on startup. A normal same-tab reload or replacement Service can restore from encrypted browser storage. If restore returns false, the viewer clicks sign in. Availability errors offer a retry. |
| Shared provider | A viewer on a site in a shared definition's audience calls the provider's native API with no provider sign-in. |
| Personal provider | A viewer connects their own provider account once in the popup, then calls the native API as themselves from any Data App. |
| Static token | A Data App sends a viewer's API key through the SDK, however it obtained the key, and later calls the provider as that viewer. |
| Add a provider | An operator creates a definition from catalog data or scratch, sets write-only secrets through CLI/API/console and completes its shared or personal setup. |
| Redefine a provider | An operator changes a definition's endpoint, old connections disconnect, and users reconnect to the same definition ID. |
| Retire a provider | An operator retires a definition, its connections disconnect, and its history remains. |
| Long-running work | A Data App admits a Job, the viewer closes the page, and the viewer later reads the result from any Data App. |
| Live events | A Data App subscribes to a provider's events and is told when it may have missed some. |
| Operator recovery | Every operator is locked out, and someone on the service host restores an operator with one command. |
| Desktop | A builder uses the same SDK and Cloud identity flow in Desktop. |

## Not included

- Attributing shared-connection actions to the signed-in viewer is the Data App's responsibility; the service forwards native requests unchanged.
- No per-app permissions, per-app grants or app approval workflow.
- No customer tenancy, billing, user directory, local passwords or identity service other than Tableau.
- No workflow builder, sync engine, arbitrary code hosting or agent runtime.
- No request quotas, rate shaping or fairness scheduling.
- No hosting platform, price, traffic level or service level is selected.
- The optional console has exactly two top-level tabs: Providers and Status & analytics.
  It is not an app builder, permission portal or provider workflow engine.
