# Verification

This document describes retained verification coverage, validation gates and remaining live acceptance gaps.
The suite exercises the service against synthetic Tableau and provider servers with real Postgres and Redis.
Some provider guides also record scoped checks against public endpoints, including [World Bank](worldbank.md) and [USGS](usgs.md).

## Public preview verification

| Workflow | Evidence | Release status |
| --- | --- | --- |
| Slack | The project owner has verified Slack in live use. The specific methods and ownership mode were not recorded. | Featured example. |
| Salesforce Platform REST | Automated fixtures cover the connection protocol and provider operations. A published Tableau Data App still needs to complete personal OAuth and a read against the intended org. | Required before public release. Follow the [Salesforce acceptance check](salesforce.md#verify-a-published-data-app). |
| Other providers | Each guide describes its own fixture coverage and any live checks. | Catalog entries are starting points for app authors. |

A first-time author walkthrough remains open.
Record whether an author new to TDAS can sign in, complete a Slack read and change the request using the example guide alone.

## Automated tests

The following checks describe the retained correctness suite and its production-path fixtures.
Run `npm test` against real Postgres and real Redis where events are involved.
Tableau and providers are stood in for by local servers.
The numbered checks below map to the test files that exercise them.
V17 measures bytes in flight on each leg rather than process memory, which tells a streaming router from a buffering one regardless of when garbage is collected.

| Check | Shows | Tests |
| --- | --- | --- |
| V1 | Bootstrap and settings validation list every failing field with its rule and no secret value. | `test/platform.test.ts`, `test/roles.test.ts` |
| V2 | Postgres connections verify the server certificate, and a mismatched CA fails startup. | `test/persistence.test.ts` |
| V3 | Tableau sign-in validates state, PKCE, nonce, ID token and current session, and the service publishes the client metadata document its client ID names, using a local stand-in for Tableau. | `test/identity.test.ts`, `test/http.test.ts` |
| V4 | Identity equality uses deployment, site ID and user ID; same username on two sites are two identities. | `test/identity.test.ts` |
| V5 | Bootstrap operator and trusted site bind to IDs on first sign-in and never match by name afterwards. | `test/identity.test.ts` |
| V6 | No Tableau role grants operator status. | `test/identity.test.ts` |
| V7 | First sign-in needs a matching proof and a single-use completion code, and a popup without an opener refuses. Redemption returns an explicit restore token. Restore requires that token and refuses expired or revoked credentials and untrusted sites without any cookie fallback. | `test/identity.test.ts`, `test/identity-transport.test.ts`, `test/http.test.ts`, `test/sdk.test.ts` |
| V7a | Every operator route refuses a restored or app bearer. App calls omit cookies and use wildcard CORS, including opaque origins. Same-origin admin cookie checks remain separate. | `test/identity.test.ts`, `test/identity-transport.test.ts`, `test/http.test.ts`, `test/operator-auth.test.ts` |
| V8 | The sign-in limit is enforced and nothing but a Tableau sign-in moves it. | `test/identity.test.ts` |
| V9 | Sealed values open only with matching purpose and record ID. | `test/sealing.test.ts` |
| V10 | Definitions validate as a whole and report every failing field. | `test/connections.test.ts` |
| V11 | In-place changes keep connections; redefinition and retirement end them and delete credentials; definition IDs survive. | `test/connections.test.ts` |
| V12 | Two API replicas see a definition change on their next checkout. | `test/connections.test.ts` |
| V13 | Personal checkout never returns a shared connection. | `test/connections.test.ts` |
| V14 | Concurrent refreshes on two replicas call the token endpoint once. | `test/connections.test.ts` |
| V15 | A connect page refuses a sign-in cookie whose identity does not match the transaction. | `test/connections.test.ts`, `test/http.test.ts` |
| V16 | Native requests and responses pass through unchanged apart from the documented headers. Provider fields cannot override TDAS HSTS, pass for a service error or cause the SDK to resend. Checks cover HSTS on errors, streams and mounted routes, and remove provider HSTS from carrier metadata. | `test/router.test.ts`, `test/http.test.ts`, `test/http-transport.test.ts`, `test/storage.test.ts`, `test/files-local.test.ts` |
| V17 | Large uploads and downloads stream through the router without being buffered: bytes in flight on each leg stay bounded far below the body size. | `test/router.test.ts` |
| V18 | Destination checks refuse private and metadata addresses at socket time, including after DNS change. | `test/outbound.test.ts` |
| V19 | The router never retries and reports whether the provider may have received a request. | `test/outbound.test.ts` |
| V20 | Job admission is idempotent per submission key and never reports an uncommitted Job. | `test/jobs.test.ts` |
| V21 | An expired lease ends the attempt with unknown remote effects, including for a replay-safe handler. The worker exits on unconfirmed lease renewal or when an aborted handler fails to settle. | `test/jobs.test.ts`, `test/job-process.test.ts` |
| V22 | Waiting Jobs release their slot and resume on a verified callback. | `test/jobs.test.ts`, `test/http.test.ts` |
| V23 | Job caps and retention windows are enforced; a success committed at or after the runtime deadline is not published, and a cancel recorded before an attempt's commit wins over its outcome, including an attempt that worker shutdown interrupts or lease recovery settles, and a success whose result cannot be stored. | `test/jobs.test.ts` |
| V24 | Events off creates no Redis client. Disabled streams return ordinary 404 and end SDK subscriptions without reconnecting, while ingestion retains events-off. Redis outages preserve unrelated routes. Public readiness keeps 200/503 with empty bodies, and internal worker readiness retains detailed checks. | `test/events.test.ts`, `test/http.test.ts`, `test/intake-protocol.test.ts`, `test/roles.test.ts` |
| V25 | Configured event signatures are verified on original bytes; age checks apply only when the configured protocol supplies timestamps. | `test/slack.test.ts`, `test/events.test.ts` |
| V26 | The tested log, error and startup paths redact the supplied secret values. | `test/platform.test.ts`, `test/roles.test.ts`, `test/http.test.ts` |
| V27 | The minified base browser SDK stays under 15 KiB. Encrypted fresh-Service restore, non-exportable browser keys, storage scope and failures, opaque frames, 401/403 outcomes, cancellation and account-aware retry behavior have regression coverage. | `test/sdk.test.ts`, `test/sdk-reload.test.ts`, `test/example-viewer.test.ts`, `test/github-example.test.ts` |

## Provider intake and console gates

These gates combine retained automated coverage with manual browser and terminal checks.
Use production API/CLI/browser/worker composition with synthetic Tableau/provider servers and real Postgres/Redis fixtures.
Browser checks must use the same HTTPS origin declared by the actual API.
Any certificate exception must be limited to the synthetic leaf key.

| Gate | Required evidence | State |
| --- | --- | --- |
| V28 | Actual API and CLI create/update/set/clear, piped/file/TTY/value conflicts, multiline keys, safe errors and no submitted values in output. Evidence: test/intake.test.ts, test/cli-secret.test.ts and test/http.test.ts; actual PTY no-echo/editing check. | Coverage retained; manual checks required. |
| V29 | Every acquisition method, client authentication and placement, nested and refresh mappings, HTTP 200 failures and data-only JSON import with endpoint mismatch. Evidence: test/intake-protocol.test.ts verifies provider-observed grants, independent RS256/ES256 signatures and normal/SSE calls; test/catalog.test.ts validates JSON sources. | Coverage retained. |
| V30 | Independent Postgres pools prove concurrent exchange, secret rotation/cache invalidation, disconnect races and stale generation commit rejection. Evidence: test/intake-protocol.test.ts and test/connections.test.ts use distinct pools and observed row-lock waits. | Coverage retained. |
| V31 | Exact/wildcard hosts, port/path/label boundaries, socket checks and synthetic service-account normal/SSE native calls through a generic Data App. Evidence: test/intake-protocol.test.ts, test/router.test.ts and test/outbound.test.ts; actual bundled-SDK browser shared/personal calls and normal/SSE delivery. | Coverage retained; manual checks required. |
| V32 | Slack, GitHub and Stripe original-byte fixtures; Graph basic clientState removal and validationToken echo; handshakes never fan out. Evidence: test/intake-webhook.test.ts exercises actual HTTP ingress and cross-replica Redis delivery; test/slack.test.ts retains catalog mapping coverage. | Coverage retained. |
| V33 | Actual console sign-in/consent/non-operator/session expiry, shared mutation API, CSRF/origin checks, both tabs, secret-safe forms and keyboard/narrow-layout behavior. Evidence: test/operator-auth.test.ts and test/console.test.ts; Chromium sign-in, denied/approved consent, both tabs and generic SDK. | Coverage retained; manual checks required. |
| V34 | Two-replica histogram/count aggregation, idempotent retry/out-of-order snapshots, restart identity, stale heartbeat and telemetry failure isolation. Evidence: test/operations.test.ts plus test/composition.test.ts with two actual API child processes, a worker, real ten-second flushes and the observed minute closing. | Coverage retained. |
| V35 | Fresh initial schema, obsolete interface removal, full tests, typecheck, lint and build under the required Node version. Evidence: Initial-schema fixtures, retained regression suite and package checks; built catalog JSON, local console assets and SDK size gate. | Coverage retained. |

The synthetic evidence covers finite fixtures, not universal vendor conformance or a proof that every possible secret value can never be disclosed.
The `test/intake-corrections.test.ts` fixtures cover production-path disable/secret staging, optional enrichment preparation failure, rejected shared OAuth readiness/reconnect, exact configured interval boundaries, activity statement counts and activity-only failure isolation.
The activity failure cases retain negative checks for expired, revoked and untrusted sessions.
No live provider keys, cloud IAM changes or unrelated credentials are needed for synthetic verification.

## Services and discovery

The service composition fixture starts the API with no providers, checks the enabled service's authenticated route and discovery action, and exercises the disabled state, an unavailable dependency and host cleanup.
The provider integration compiles a separate package against the public entry point, uses TLS provider fixtures and real Postgres, and checks per-definition options, credential ownership and detach and redefine races across two API instances.
The discovery checks cover the minimal anonymous bootstrap, stable CLI download URL, byte count and SHA-256, public SDK imports, authenticated release metadata, viewer filtering, operator removal and rejected revoked or expired credentials.
They check that provider and Slack JSON inventories require an app or operator bearer independently of HTML mode, with admission enforcement and no cookie fallback.
`test/tools-html.test.ts` covers the default-off setting, explicit HTML opt-in and disabled HTML with released pages removed.
It checks bootstrap link restrictions, 404 responses for omitted pages and authenticated catalog transformations.
`test/identity-transport.test.ts` and `test/http-transport.test.ts` exercise the token and response policies through listening HTTP paths.
Earlier release evidence includes a clean Linux client downloading the CLI over test HTTPS, installing the archive with npm, running help and using an isolated Secret Service keyring for operator loopback sign-in.
That historical check does not establish acceptance of the current download and sign-in changes.
Earlier browser SDK and declaration checks downloaded and compiled them outside the checkout.
The retained SDK popup fixture reads the viewer discovery projection after explicit sign-in to the Tableau stand-in.
Live Cloud and Desktop acceptance of the current flow remains outstanding.

## Slack coverage

The [capability index](slack-capabilities.md) can be regenerated from Slack's reference pages and checked against the published XML sitemap.
The [Slack operation checks](../test/slack-operations.test.ts) verify the seven named operations and their reference bindings.
The [report fixtures](../test/slack-reports.test.ts) exercise report argument encoding and error envelopes, and the [analytics fixtures](../test/slack-analytics.test.ts) exercise compressed file decoding.
The [HTTP API and browser SDK fixtures](../test/slack-service.test.ts) exercise an explicitly bound operation, rate-limit propagation and native message posting on the same connection.
The upload example uses synthetic preparation, transfer and completion responses.
The public Slack Status current and history endpoints have been checked live without Slack credentials.
The owner’s live Slack confirmation does not identify individual methods.
The [reference checks](../test/slack-index.test.ts) validate index metadata and platform-reference links.
They do not exercise SCIM, Audit Logs or Legal Holds calls.
Those native examples have no retained call fixtures or method-specific live acceptance.

## Run the checks

Use the supported Node version and local Postgres/Redis setup in [running](running.md).
Run `npm ci`, `npm run typecheck`, `npm run lint` and `npm test`.
The test command builds the application before starting the test fixtures.
Complete the manual PTY and browser checks in V28, V31 and V33 separately; automated tests do not replace them.
Record the revision and environment with any acceptance results.

## Not verified live

Live evidence for the following scenarios is still outstanding.

- First use and return visits on Tableau Cloud, including a direct sign-in click when needed, silent same-tab reload and replacement-Service restore where storage works, and popup reuse of a valid first-party sign-in.
- The same journeys from Tableau Desktop.
- Storage partition and app-origin isolation in Cloud Data App frames across sites and pods, independent tabs and opener-inherited sessionStorage.
- Opaque or storage-unavailable frames with explicit sign-in clicks, same-Service in-memory renewal, and local sign-out followed by restore or a protected request.
- Shared and personal calls to the same provider from one Data App.
- Each catalog definition against its provider, including the particular configured webhook primitives.
- Adding, redefining and retiring a definition with no redeploy.
- CLI sign-in and operator recovery.
- A Job that outlives the page.
- Provider events reaching a Data App.
- Verified TLS to a hosted Postgres.
- [Tableau group admission](identity.md#configure-tableau-cloud-groups) on each target site with two distinct users, group changes, name reuse and no data source republish.
- [Heroku automation](heroku.md) on a disposable target with the intended plan, CLI, token permissions and database ownership, including rotation, cleanup and restore.
- Both supported development operating systems on the final integrated revision; prior runs do not prove a changed revision.
- Files object operations against a live GCS bucket with HMAC credentials.

## Known limitations

- The service does not verify which Tableau site the calling app runs on.
- Whether Tableau's central sign-in can reuse an existing Tableau Cloud session is unknown.
- Tableau Server is outside the supported Data App hosts. An external Tableau Server reporting connection has a separate [provider contract](tableau.md).
- The data catalog installs no Job handler; Jobs require an explicit code extension.

## Service admission

`test/service-admission.test.ts` covers exact account bindings, policy changes, stale replicas, group expiry, outages and concurrent refresh.
`test/tableau-membership.test.ts` exercises signed requests against a local HTTPS endpoint and rejects ambiguous results.
`test/roles.test.ts` exercises activation, startup and explicit rollback to trusted sites.
`test/jobs.test.ts`, `test/connections.test.ts` and `test/events.test.ts` check access during asynchronous work, provider dispatch and buffered delivery.
`test/admission-storage.test.ts` removes access between credential enrollment and activation and verifies cleanup across API and worker restarts.

## Relational Storage

`test/storage.test.ts` exercises opt-in startup and availability, two API replicas and real restricted PostgreSQL logins, Tableau stand-in identities, private workspace creation and creation replay, generated CRUD, migration replay and rollback, foreign-key navigation, exact decimals, atomic SQL function calls, row policies, role changes, revision repair, and operator suspension, transfer and purge.
`test/storage-privileges.test.ts` checks fresh installation and readiness against host schema permissions in both provisioning modes.
`test/storage-installation-mode.test.ts` exercises mode selection, upgrades from existing workspace IDs, concurrent initialization and direct API requests to a misconfigured replica.
`test/storage-supplied.test.ts` runs a SCRAM PostgreSQL host whose database owner lacks `CREATEROLE` and exercises operator enrollment, password verification, rotation, workspace access and purge.
`test/storage-toolkit.test.ts` covers viewer CLI handoff, separate operator credentials, workspace configuration and replay, request contracts, stable CLI bootstrap and public optional SDK imports.
Its browser helper checks use an explicitly signed-in Service for workspace calls.
`test/storage-automation.test.ts` and `test/storage-provisioner.test.ts` exercise PostgreSQL login proofs, capacity, retries, activation, rotation and cleanup with a simulated credential host.
`test/storage-heroku.test.ts` checks the host adapter against local command and HTTP fixtures.
The automated workspace journeys use synthetic Tableau identities.
Live Tableau Cloud and Desktop Storage sign-in and application use remain to be verified.

## Files

`test/files-local.test.ts` exercises workspace permissions, object operations and signed downloads against a local filesystem.
`test/files-gcs.test.ts` checks native Google HMAC signatures against fixed vectors and exercises create-only writes on an HTTP fixture.
`test/files-admission.test.ts` checks restricted links, browser sign-in and viewer bearer redemption.
`test/files-downloads.test.ts` checks service-origin links, workspace state, browser download pages and attachment names.
`test/files-s3-pools.test.ts` covers the separate connection pool used for object streams.
`test/files.test.ts` exercises the service against an actual S3-compatible endpoint when `TDAS_TEST_S3_ENDPOINT` is set.
It skips that integration when the endpoint is absent.
Use a dedicated test bucket and test credentials for the S3 run.

## Worker shutdown

`test/jobs.test.ts` holds a lease renewal open while the worker stops and checks that shutdown waits for it.
