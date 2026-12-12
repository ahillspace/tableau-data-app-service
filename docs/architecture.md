# Architecture

This document describes the service's topology, trust boundaries and components.
Each component lists what it owns, its interface, the invariants it keeps, how it fails and recovers, and where it extends.
Shared types are in [contracts](contracts.md).

## Topology

```text
Data App / browser SDK ────┐
Service sign-in popup ─────┼──► API replicas ──► Tableau Cloud and provider APIs
Operator CLI / console ────┘       │    │
                                   │    ├──► Dedicated Storage Postgres (optional)
                                   │    ├──► Files backend (optional, one per installation)
                                   │    └──► Redis Pub/Sub (optional events)
                                   ▼
                            Core Postgres ◄──── Worker replicas
                                                │
                                                ├──► Provider APIs for Jobs
                                                ├──► Tableau Cloud for group checks (optional)
                                                └──► Heroku and Storage Postgres for logins (optional)
```

The generated [offline specification](specification.html) includes the current interactive system map.
Relational Storage uses a dedicated PostgreSQL database, and Files uses one configured S3-compatible, GCS or local directory backend.
Both are optional and report their state through authenticated discovery.
The API and worker roles are one codebase started with a role argument.
API and worker replicas scale independently.
Deploy one API replica when Files uses a local directory.
Core Postgres holds identity, connections, Jobs and installation state.
The host activates an optional access policy there.
The API and worker share its revision, named account bindings and group decisions.
An installation that shares its core database can set `DATABASE_SCHEMA` to keep those tables and their migration history together.
Relational Storage keeps workspace control records and application tables in a separate database selected by `STORAGE_DATABASE_URL`.
It can run on a different host from TDAS and the core database.
With Heroku automation, the existing worker prepares logins and the API activates the workspace when its author returns.
The worker can clean up unused credentials without the author signing in again.
Files keeps bucket metadata and object bytes in its selected backend.
Redis carries live events only and is absent when events are off.

## Trust boundaries

| Boundary | What crosses it | What the service relies on |
| --- | --- | --- |
| Data App frame to API | Proof-bound redemption, explicit restore token or bearer, with cookies omitted. | The proof, token or bearer and current admitted identity. The calling origin is never trusted and is usually opaque. |
| Popup to API | First-party sign-in cookie, form posts, OAuth redirects. | The cookie on the service origin, and PKCE and `state` for every redirect. |
| Operator tools to API | CLI bearer or same-origin console operator cookie. | Tableau identity, explicit consent and a current operator grant; cookie mutations additionally require exact Origin and session-bound CSRF proof. |
| TDAS to Tableau | Sign-in, session lookup and optional group queries in the verified user's identity. | Signed identity and verified TLS, plus a matching site, account and query result. |
| Worker to Heroku | Credential inventory, creation, verification, rotation and removal on one configured add-on. | A host token, verified app and database, a durable operation and proof of the role's identity before mutation. |
| API and worker to providers | Native requests carrying sealed credentials once opened. | Definition API hosts, destination checks at socket time, verified TLS. |
| Provider to API | OAuth callbacks, Job callbacks, event deliveries. | `state` for OAuth; per-source verification for callbacks and events. |
| Host to service | Bootstrap, access policy, optional service credentials, sealing keys and recovery commands. | Host access and the sealing key; operator-supplied input files remain outside service persistence. |

The service does not trust or verify which Tableau site the calling app runs on.
See [identity](identity.md#verify-app-location).

## Components

Each entry gives the source location, public interface and operational responsibilities of a service component.
The dependency view follows calls between those components.
The process entry point in `src/main.ts` selects and wires the API, worker and host initialization roles.

### Platform

- **Owns:** settings and bootstrap loading, structured logging with secret redaction, the clock, structured errors, outbound HTTP with destination checks.
- **Source:** `src/platform`.
- **Interface:** `loadSettings()`, `loadBootstrap(value)` for inline JSON or a file path, `Log`, `ServiceError`, the `Clock` type, `Outbound`.
- **Invariants:** a secret value is never written to a log line or an error message; configuration errors name every failing field and its rule.
- **Failure:** invalid configuration stops startup before the process accepts traffic, with every failing field listed.
- **Extension:** a new setting or bootstrap field is added to one schema.

### Persistence

- **Owns:** the core Postgres pool, schema migrations, transactions, installation revision and audit records.
- **Source:** `src/persistence`.
- **Interface:** `openDatabase()`, `migrate(db, { schema })`, `assertSchemaCurrent(db)`, `transaction(db, fn)`, `bumpRevision(tx)`, `currentRevision(db)`, `writeAudit()`.
- **Invariants:** core connections verify the server certificate and use the configured schema when set.
  The `migrate` command applies core migrations.
  The API, worker and host admin commands require a migration history that matches the running release.
- **Failure:** a lost database connection fails operations in flight; an operation with an unknown outcome is retried only under an explicit idempotency contract, such as a metric snapshot sequence.
- **Extension:** add a numbered migration to the migration index and update the typed core schema. Storage maintains its own initializer and upgrade checks.
- **Detail:** [operations](operations.md), including [metrics](metrics.md).

### Sealing

- **Owns:** authenticated encryption of every stored secret, and resealing under a new key.
- **Source:** `src/sealing`.
- **Interface:** `Sealer.seal(purpose, recordId, plaintext)`, `Sealer.open(purpose, recordId, sealed)`, `reseal(db, sealer)`.
- **Invariants:** a sealed value opens only with the same purpose and record ID; each sealed value names its key ID.
- **Failure:** a missing or wrong key fails closed and names the key ID, never the value.
- **Extension:** Key retirement follows the [core, Storage and Files inventory](operations.md#sealing-key).

### Identity

- **Owns:** deployments, the service's Tableau client metadata document, trusted sites, service admission, verified Tableau sign-in, operators, sign-in sessions, app sessions and bearers, the app registry and the "verify app location" step.
- **Source:** `src/identity`.
- **Interface:** `beginTableauSignIn`, `completeTableauSignIn`, `startAppSignIn`, `issueCompletionCode`, `redeemAppSignIn`, `restore`, `authenticate(bearer)`, `authenticateOperator(bearer)`, `beginOperatorSignIn`, `approveOperatorSignIn`, `redeemOperatorCode`, `revokeSessions`, the directory of sites and operators and the shared `Admission` checks.
- **Invariants:** an identity is a deployment, a site ID and a user ID; operator status comes only from the operators table; the last verified Tableau sign-in time is set only by a Tableau sign-in.
  Service admission applies before resource-specific permissions.
- **Failure:** a Tableau outage prevents new sign-ins.
  Existing sessions that depend on group membership require a fresh decision when the cached result expires.
  A missing decision or mismatched policy revision stops protected work.
- **Extension:** a deployment kind is a `DeploymentAdapter` with `authorizationUrl` and `complete`; `tableau-cloud` is the one adapter.
- **Detail:** [identity](identity.md).

### Connections

- **Owns:** typed protocol execution, definitions and their versions/generations, application secrets, owner-bound credentials, setup, refresh/exchange, OAuth callback and disconnect.
- **Source:** `src/connections`.
- **Interface:** `DefinitionStore` (`create`, `patch`, `redefine`, `retire`) for operators, `listForApp`, `startConnect`, `beginConnect`, `completeConnect`, `setPersonalCredential`, write-only secret mutation, `disconnectOwn`, `disconnectAny`, `checkout(caller, definitionId, signal)` returning a credential lease.
- **Invariants:** a credential is used only with the definition generation that issued it; a personal checkout never returns a shared connection; credentials are never returned to a caller.
- **Failure:** a refresh the provider rejects because the grant is gone marks the connection `needs-authorization`; any other refresh failure fails the request and leaves the connection as it was.
- **Extension:** catalog data describes another supported provider; a new protocol adds one shared implementation, while capabilities and Jobs retain explicit code extensions.
- **Detail:** [connections](connections.md).

### Catalog

- **Owns:** installation templates for independent connection definitions.
- **Source:** `src/catalog`.
- **Interface:** the template list and detail endpoints and the CLI's catalog commands.
- **Invariants:** copying a template creates a definition with its own ID, configuration and audience.
- **Failure:** invalid template data fails validation at load time.
- **Extension:** add a template that conforms to the shared definition schema.
- **Detail:** [provider catalog](presets.md).

### Provider packages

- **Owns:** the installed provider operations, their typed options and their discovery metadata.
- **Source:** `src/extensions`.
- **Interface:** `installedExtensions()` registers built-in packages through the Connections extension registry.
- **Invariants:** code ships with the service, while bindings and typed options belong to each definition.
- **Failure:** the router rejects an operation that the current definition does not expose.
- **Extension:** implement an operation in its provider package and register the package in the built-in list.
- **Detail:** [provider catalog](presets.md).

### Operations

- **Owns:** process heartbeats, installation status, bounded metric snapshots and their retention.
- **Source:** `src/operations`.
- **Interface:** `Metrics` records and flushes measurements and `Operations` reads installation status for the operator API.
- **Invariants:** snapshots identify the process and sequence so retries preserve counts across replicas.
- **Failure:** status exposes the age of the last observation when a process stops reporting.
- **Extension:** add a bounded measurement and expose its aggregation through the operator contract.
- **Detail:** [metrics](metrics.md).

### Router

- **Owns:** native request forwarding, named provider operation admission, API host selection and streaming.
- **Source:** `src/router`.
- **Interface:** `NativeRouter.forward(request)` returning a streamed response, and `NativeRouter.capability(...)`.
- **Invariants:** the router sets the credential and applies the documented [request and response header rules](routing.md#what-the-router-changes).
  It never retries provider requests.
- **Failure:** a provider's own error returns its native status and body; a transport failure returns a service error that says whether the request may have reached the provider.
- **Extension:** attached provider operations use the native transport through a scoped request function.
- **Detail:** [routing](routing.md).

### Jobs

- **Owns:** Job admission, the durable queue, execution, external task waits, callbacks, results and retention.
- **Source:** `src/jobs`, `src/worker`.
- **Interface:** `JobService` (`submit`, `get`, `listOwn`, `list`, `result`, `cancelOwn`, `cancelAny`, `callback`) and `JobWorker`; handlers come from the explicit code extension registry.
- **Invariants:** the Jobs table is the only queue for Jobs.
  A submission key admits at most one Job per owner and handler.
  Execution requires current admission for the owner.
  Recovery respects recorded uncertainty and the handler's replay policy.
- **Failure:** an expired running lease ends the Job as `interrupted`, or `cancelled` if cancellation was requested.
  The worker records the uncertain outcome because the original attempt may still be running.
- **Extension:** a new handler is explicit code registered with Jobs and a narrow applicability contract.
- **Detail:** [jobs](jobs.md).

### Events

- **Owns:** event sources, verification of incoming deliveries, Redis fan-out, server-sent event streams.
- **Source:** `src/events`.
- **Interface:** `EventService.ingest(definitionId, delivery)`, `EventService.open(principal, definitionIds, sink)`.
- **Invariants:** with events off no Redis client exists.
  Delivery requires a current session, admission and a matching site audience, including when a slow client resumes.
- **Failure:** a Redis outage stops event fan-out and leaves every other component serving.
- **Extension:** webhook data selects shared verification primitives; a genuinely new protocol adds one bounded verifier.
- **Detail:** [events and SDK](events-sdk.md).

### Relational Storage

- **Owns:** a dedicated PostgreSQL database, workspace control records, scoped workspace logins and generated GraphQL models.
- **Source:** `src/storage`.
- **Interface:** workspace and operator routes mounted as an independent service, `storage-init` for installation and upgrades and `tdas storage` for authors and operators.
- **Invariants:** each workspace has its own schema and model, reader and editor logins, provisioned by TDAS or supplied by the database host; every transaction sets the verified caller identity, and admissions recheck current grants, site trust and the session.
  Heroku login preparation uses the original requester's admission.
  Only an authenticated repeat of the owner's request can publish a prepared workspace.
- **Failure:** an unusable database leaves Storage unavailable while unrelated routes keep serving.
  An unavailable host stops new automatic provisioning.
  A failed migration leaves the previous revision intact.
  After database purge commits, the tombstone survives pending host cleanup.
- **Extension:** an app adds SQL tables, views and functions in migrations, and Storage generates the GraphQL surface from that model.
  Another credential provider implements `StorageHost` and leaves authorization and lifecycle decisions in Storage.
- **Detail:** [storage](storage.md).

### Files

- **Owns:** workspace-scoped logical buckets and objects in one selected backend: S3-compatible storage, GCS through its XML API or one persistent local directory.
- **Source:** `src/files`.
- **Interface:** workspace-scoped bucket, upload, download, list, remove and sign routes, plus the `files` part of the browser Storage SDK.
- **Invariants:** Files requires Storage and a single backend.
  Ordinary routes check workspace authority.
  A signed TDAS link grants a time-limited read of one object and also requires an admitted recipient in restricted mode.
- **Failure:** discovery reports Files unavailable if configuration or workspace authorization lookup fails.
  An object-store outage surfaces when an operation accesses the backend.
  An interrupted local upload preserves the previous object.
- **Extension:** another object store adds one backend implementation behind the existing Files service.
- **Detail:** [files](files.md).

### HTTP surface

- **Owns:** Fastify routes, request parsing, error shapes, CORS, cookies and service pages.
- **Source:** `src/http`, `src/contracts`, `src/reference`.
- **Interface:** the routes in [API](api.md).
- **Invariants:** Data App routes use wildcard CORS and omit cookies, including restore and redemption.
  Console cookies are same-origin admin transport only.
  Pages use no-store, no-referrer and restrictive CSP.
  Every API response carries the fixed service HSTS policy.
- **Failure:** service errors use a stable code and message.
  Native provider responses retain their status and body.
- **Extension:** mount a service through the existing route, guard and discovery interfaces.
- **Detail:** [API](api.md).

### Browser SDK and CLI

- **Owns:** the Data App SDK, operator CLI tdas, optional console assets and host command tdas-admin.
- **Source:** `src/sdk`, `src/cli`, `src/console`, `src/admin`.
- **Interface:** described in [events and SDK](events-sdk.md) and [running](running.md).
- **Invariants:** the browser SDK keeps its active bearer in memory and optionally saves its restore token encrypted in sessionStorage with a non-exportable key in IndexedDB.
  Browser storage scope and the normalized TDAS origin and app ID separate saved restore selections.
  A Service that has selected a token never loads another viewer from storage.
  The CLI keeps viewer and operator bearers in separate system credential-store entries.
- **Failure:** opaque frames and unavailable storage retain interactive sign-in and in-memory renewal.
  An expired or revoked session requires a fresh bearer before the caller can access protected routes.
  Local sign-out cancels pending work and clears active credentials while retaining restore ability.
- **Extension:** add a client action alongside its HTTP contract and retain the shared authentication flow.
- **Detail:** [running](running.md).

## Dependency direction

Platform and persistence sit at the bottom.
Sealing depends on platform.
Identity and connections depend on persistence and sealing.
Catalog depends on Connections for definition validation.
Provider packages depend on the Connections extension contract.
Operations depends on Persistence and Connections.
Router depends on Identity, Connections, Provider packages and Operations.
Jobs and events depend on identity and connections.
Relational Storage depends on Persistence for core authorization records.
Files depends on Relational Storage workspace authority and one configured object backend.
The HTTP surface depends on every component above it.
Browser SDK and CLI depend on HTTP surface through the shared API.

## Roles

| Role | Runs | Scales |
| --- | --- | --- |
| `api` | HTTP surface, router, sign-in, shared operator API, optional console, optional Storage and Files services, metric flushes, heartbeats, event ingest and streams. | Multiple replicas with a remote Files backend or Files disabled. One replica with local Files. |
| `worker` | Job execution and recovery, optional Heroku login management, retention and session cleanup, heartbeats and health routes. | Horizontally; claims rows with `FOR UPDATE SKIP LOCKED`. |
| `migrate` | Migrations, then exits. | Once per release. |
| `admission-activate` | Validates group checks where required and activates the configured service access policy. | Once per policy change while serving roles are stopped. |
| `storage-init` | Initializes or upgrades the dedicated Storage database, then exits. | At setup and when a Storage upgrade requires it. |
| `tdas-admin` | Host-local commands: operator recovery and resealing. A separate command, not a role of the service process. | On demand. |

## Dependencies

Each runtime dependency has one job, where the job is security-sensitive or protocol-heavy enough that maintained code beats code written here.

| Package | Used by | Job |
| --- | --- | --- |
| `fastify` | HTTP surface | HTTP server, routing and streaming request bodies. |
| `kysely` and `pg` | Persistence | Typed queries and the Postgres driver with verified TLS. |
| `oauth4webapi` | Identity | Tableau OAuth 2.0, PKCE and OpenID Connect validation. |
| `undici` | Platform outbound | Outgoing HTTP for the router, connections and protocol requests, with streaming and a socket-time destination check. |
| `ipaddr.js` | Platform outbound | Address range classification for destination checks. |
| `zod` | Platform, identity, connection definitions and CLI | Validates settings, protocol inputs and shared contracts. |
| `libpg-query`, `postgraphile` and `postgres-array` | Relational Storage | Parse migrations, build and execute the workspace GraphQL schema and read PostgreSQL array metadata. |
| `@smithy/core` and `@smithy/signature-v4` | Connections | Sign AWS provider requests using the definition's credentials. |
| `saxes` | Provider packages | Parse bounded XML responses for Amazon S3 and Azure Blob Storage operations. |
| `canonicalize` | Jobs | Canonical JSON for submission key comparison. |
| `redis` | Events | Publish and subscribe, loaded only when events are on. |
| `@napi-rs/keyring` | CLI | Stores viewer and operator bearers in the system credential store. |
| `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` | Files | S3-compatible and GCS object operations and streamed uploads. |

The browser SDK has no runtime dependencies.
Development uses `typescript`, `esbuild`, `@biomejs/biome`, `@types/node`, `@types/pg` and Node's built-in test runner, with tests running against the developer's installed Postgres and Redis.

## Independent services and discovery

The API entry point opens each enabled service with the existing caller and operator guards, then mounts its Fastify routes.
Service code owns its configuration validation, dependencies, routes and caller-specific discovery contribution.
When a dependency becomes unavailable, the service contributes that state and its route can return a typed 503.
The host closes opened services in reverse startup order.
Operators receive state for deployed disabled services, while viewers receive links and actions from services exposed to them.
Storage and Files are mounted this way, and their state and links appear in authenticated discovery according to their exposure.

Anonymous discovery provides CLI installation details and the base SDK bootstrap, with sign-in guidance when optional HTML is enabled.
It exposes no release version, catalog, service availability or installation inventory.
Authenticated discovery adds compatible release metadata and projects authorized state at request time.
The provider and Slack JSON indexes independently require an app or operator bearer.
Optional HTML tools default off and do not control public SDK assets, CLI downloads or first-party sign-in pages.
Authenticated discovery uses current definition and owner connection data without refreshing credentials or probing provider endpoints.
Provider package code is installed at deployment, while attachment and typed options live with each runtime definition and its ordinary version.
An admitted operation captures its options and definition generation.
Every provider send rechecks credential authority for that generation and releases database locks before the provider business request.
