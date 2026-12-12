# Running

How to install, configure and operate an installation.

## Prerequisites

- Node 26.13 or later within Node 26.
- A core Postgres 16 or later database, reachable by the API, worker and migration process over verified TLS.
- Redis 7 or later, only for events.
- A dedicated PostgreSQL database, only for [Relational Storage](storage.md).
- An S3-compatible bucket, GCS bucket or persistent directory when [Files](files.md#configuration) is enabled alongside Storage.
- An HTTPS public origin for the service, reachable from Tableau's sign-in service.

## Install

```sh
npm ci
npm run build
```

The build compiles the service to `dist/`, including the browser SDK at `dist/sdk/index.js`, and fails if the minified SDK reaches 15 KiB.

## Configure

Set the host [configuration](operations.md#configuration); [.env.example](../.env.example) lists every setting.
Write the bootstrap JSON, as a file or as the `BOOTSTRAP` value itself:

```json
{
  "publicOrigin": "https://service.example",
  "deployments": [
    { "id": "cloud-west", "kind": "tableau-cloud", "podOrigin": "https://pod.online.tableau.com" }
  ],
  "firstSite": { "deploymentId": "cloud-west", "contentUrl": "example-site" },
  "firstOperator": { "deploymentId": "cloud-west", "siteContentUrl": "example-site", "username": "operator@example.com" }
}
```

Deployment IDs are slugs, `tableau-cloud` is the one kind, and pod origins are HTTPS.
`publicOrigin` may be left out when `PUBLIC_ORIGIN` is set, and `signInLimit` sets the sign-in limit in seconds.
The bootstrap JSON holds no secrets.
Ordinary [Tableau sign-in](identity.md#tableau-client) needs no advance registration.
If you restrict TDAS by group, [configure a connected app and a published data source](identity.md#configure-tableau-cloud-groups) for each site using groups.

## Run

For a new installation open to all verified users on trusted sites, run `migrate` once and start the API and worker as separate processes.
For restricted access, [activate the policy](identity.md#activate-or-roll-back-a-policy) after `migrate` and before starting either role.

```sh
node dist/main.js migrate
node dist/main.js api
node dist/main.js worker
```

Each role reads the host settings from its environment; `node --env-file=.env dist/main.js api` loads them from a file.
For a core schema upgrade, stop all API and worker replicas, run the new release's `migrate` command once, then start the matching API and worker binaries.
Both serving roles require the core database's migration history to match the release.
For an opt-in Storage database, run `node dist/main.js storage-init` before starting the API and worker.
The [Heroku guide](heroku.md) covers optional automatic provisioning in the worker and the checks required before authors use it.
Follow the [Storage deployment instructions](storage.md#deploy) for a new Storage database or the [Storage upgrade procedure](storage.md#upgrade-an-existing-storage-installation) for an existing one.
For Files, configure its backend on the API after preparing Storage.
Deploy a single API instance when the Files backend uses a local directory.
To run on Heroku, use the included Procfile and follow the [Heroku guide](heroku.md).

## Upgrade the server and browser clients

Upgrade the server and bundled SDK together because app redemption now returns a private `restoreToken` and restore requires that explicit JSON field.
Older SDK copies that rely on a restore cookie do not implement this contract.
Refresh any self-hosted or bundled base SDK copies and their declarations from the same release.
For Storage and Files, also update `storage.js`, `storage.d.ts` and `files.d.ts`, retaining the relative `./index.js` import and the declaration dependencies alongside them.
Call `service.restore()` on startup, show the selected account on success and offer a direct sign-in click when it resolves `false`.
Offer retry for availability errors, as shown in [SDK usage](events-sdk.md#browser-sdk).
The SDK keeps the active bearer in memory and, where storage works, encrypts the restore token in sessionStorage with a non-exportable key in IndexedDB.
A normal same-tab reload or replacement Service can use that saved token.
Opaque frames and unavailable storage still require a sign-in click on a fresh page and support in-memory renewal.
The previous release cannot seed the new page's storage, so the first visit after upgrading needs an explicit sign-in click.
Optional HTML guides and examples now require `TOOLS_HTML_ENABLED=true`.
Provider catalog and Slack index clients must send a valid app or operator bearer regardless of HTML mode.
Public readiness consumers must use HTTP 200 or 503 without parsing a body.
Check the [HTTPS hostname requirements](operations.md#https-response-policy) before rollout.
Updating public release artifacts is separate from deploying an installation.
Regenerate and distribute matching artifacts when publishing a release, then follow the installation rollout procedure for deployment.

## Operate

Start at `https://<service>/v1/discovery` and resolve `cli.href` against that origin.
Download the CLI archive as `tdas-cli.tgz` into the directory where you want to install the client.
The public URL is stable at `/v1/tools/tdas-cli.tgz`.
The versioned archive filename is internal release metadata.
Verify its size and SHA-256 against `cli.bytes` and `cli.sha256`, then run `npm install ./tdas-cli.tgz` from that directory as shown in `cli.install`.
Anonymous discovery supplies installation prerequisites and runtime compatibility without release versions.
Use `tdas discover --operator` or `tdas discover --viewer` after sign-in for release versions, catalogs and authorized installation details.
The archive requires the Node range shown in discovery and access to the npm registry for its runtime keyring dependency.
Viewer and operator sign-in require a working system credential store, such as an unlocked Secret Service keyring on Linux.
The CLI saves viewer and operator bearers in separate entries.
It does not save or display the restore token returned by viewer redemption.
Run `./node_modules/.bin/tdas --help` for command usage.
You can also run the CLI from the service checkout with `node dist/cli/tdas.js`.
The separate `tdas-admin` executable is available on the service host.
`--service` defaults to `TDAS_SERVICE`, then to the service of the last login.
Wherever a command takes `<site>`, it accepts the trusted site's record ID or its content URL, when that names one site.
Content URLs are matched without case sensitivity across all deployments.
Use the record ID when several sites match, including names that differ only in case.
For the default site, pass an explicit empty argument, such as `tdas sites disable ''` or `tdas definitions update crm --audience add ''`.
If several deployments have a default site, use its record ID instead.
A definition file's `audience` takes record IDs, which `tdas sites list` shows.
When an update combines a changes file with audience flags, the flags modify the file's replacement audience, or the current audience if the file omits it.
A malformed replacement audience is rejected without saving any changes.

```sh
tdas discover --service https://service.example
tdas login --service https://service.example
tdas discover --operator
tdas whoami
tdas sites list                                     # trusted site record IDs for audiences
tdas definitions create crm.json
tdas definitions secret crm clientSecret      # hidden prompt on a TTY
tdas definitions connect crm                  # shared browser or machine setup
tdas definitions update crm --audience add example-site
tdas definitions redefine crm crm.json  # ends existing connections
tdas definitions retire crm                   # ends existing connections
tdas sites add cloud-west other-site
tdas operators add cloud-west other-site someone@example.com
tdas apps
```

| Command | Does |
| --- | --- |
| `discover --service <origin> [--operator or --viewer]` | Read public discovery or use a stored bearer for caller-specific details. |
| `login --service <origin>`, `logout`, `whoami` | Sign in through the browser, sign out, or inspect an operator identity. Add `--viewer` to use a separate viewer credential. |
| `definitions list`, `definitions show <id>` | Read definitions. |
| `definitions create <file.json>` | Create a definition. |
| `definitions bind <id> <qualified-operation> [<options.json>]` | Enable one installed operation and optionally replace its nonsecret options. |
| `definitions unbind <id> <qualified-operation>` | Remove an individual operation binding. |
| `definitions secret <id> <field>` | Write clientSecret, signingSecret, signingPrivateKey or a shared credential using piped stdin, --from-file, hidden prompt or warned --value. |
| `definitions connect <id>` | Shared authorization_code setup in the browser, or synchronous local client_credentials setup with no browser. |
| `definitions update <id> [<changes.json>] [--audience add\|remove <site>] [--enable] [--disable]` | Change in place. |
| `definitions redefine <id> <file.json>`, `definitions retire <id>` | Redefine or retire; both end existing connections. |
| `connections list [--definition <id>] [--status <status>] [--limit <n>] [--before <connectionId>]`, `connections disconnect <connectionId>` | Read and end connections. Pass the last connection ID as --before to read older matches with the same filters. The default limit is 100 and the maximum is 1000. Stop when a page has fewer rows than the limit. |
| `sites list`, `sites add <deployment> <content-url>`, `sites enable\|disable\|remove <site>` | Manage trusted sites. |
| `operators list`, `operators add <deployment> <site-content-url> <username>`, `operators remove <operatorId>` | Manage operators. |
| `apps` | App registry. |
| `jobs list [--state <state>] [--handler <name>] [--before <jobId>]`, `jobs cancel <jobId>` | Every Job. |
| `sessions revoke <deployment:siteId:userId>` | End every session for an identity. |
| `audit [--definition <id>] [--limit <n>] [--before <id>]` | Audit log, optionally restricted to definition and connection activity for one definition before pagination. |

Host-local commands, run where the service runs with the same settings:

```sh
tdas-admin operators add --deployment cloud-west --site example-site --user operator@example.com
tdas-admin reseal
```

## Normal secret input

```sh
# Keep the input file outside the repository and use ordinary filesystem protection.
tdas definitions secret crm clientSecret --from-file ./client-secret.txt
tdas definitions secret models credential < ./service-account.json
tdas definitions secret crm signingSecret --clear
```

Piped stdin is the default input source when stdin is not a TTY.
With no explicit source on a TTY, the CLI prompts without echoing.
The --value option warns on stderr that shell history and process listings can expose the argument.
Conflicting sources fail before submission, including piped stdin plus an explicit source.
File and stdin input preserve multiline keys and JSON; no secret is printed on success or failure.
Blank input never clears a value; --clear explicitly clears it and cannot be combined with a value source.
The CLI fetches the safe version before mutation and reports a concurrent edit instead of silently overwriting it.
Create and update accept the same write-only API fields, but real secret-bearing files never belong in the repository.

## Console

Set CONSOLE_ENABLED=true to serve /console and the locally bundled assets on the API server.
Open /console, sign in through Tableau and approve operator access using the same grant and consent owner as tdas.
A Tableau administrator role alone grants no operator access.
Providers supports catalog/scratch setup, properties, edits, write-only rotation, shared browser or machine connect and retirement.
Status & analytics reads the same protected status, metric and audit JSON available to other operator tools.
Disabled events, unavailable dependencies, stale data and unknown observations are distinct.
The console stores no bearer in browser storage.
See [console](console.md) for cookie/CSRF requirements and [metrics](metrics.md) for count and latency meanings.

## Provider setup

Read the catalog with GET /v1/admin/catalog, copy a template's definition and supply its required public fields and audience site IDs.
Submit it through tdas definitions create or POST /v1/admin/definitions.
Set application secrets separately from shared connection credentials.
For service-account JSON, the selected catalog mapping imports only supported credential fields and verifies token_uri against the configured token endpoint.
Complete shared authorization_code setup with tdas definitions connect, or let each viewer connect a personal definition through the generic Data App interface.
Creating or redefining client_credentials with complete application prerequisites establishes initial local authorization unless credential is explicitly null.
If application secrets are supplied later, run tdas definitions connect after setting them.
Use the same command to reconnect after disconnect, a rejected grant or the configured reauthorization interval; ordinary edits and secret rotation never renew machine authorization.
Machine Connect confirms local setup without a browser or provider request, and exchanges lazily at checkout.
Static/JWT credentials are sealed through normal secret entry.
A missing optional webhook signingSecret affects ingress only, not native checkout.
[Catalog recipes](presets.md#native-request-recipes) demonstrate concrete multi-host selection, shared/personal use and streamed responses.

## Test

```sh
npm test
npm run lint
npm run typecheck
```

Tests start their own Postgres and Redis from the developer's local installations on macOS or Linux, and stand in for Tableau and providers with local servers.
They need `openssl`, Postgres (`initdb`, `postgres`, `pg_isready`, found through `pg_config` or on the path) and `redis-server` with `redis-cli`.
`TDAS_TEST_INITDB`, `TDAS_TEST_POSTGRES` and similar variables point at a binary that is elsewhere.

## Worker supervision

Run each worker under an independent host supervisor that confirms process exit before starting its replacement.
Restart unsuccessful exits, including the worker's fail-stop when a handler ignores abort for ten seconds.
Every live sibling attempt stops with that process.
Workers that recover expired claims mark them interrupted, or cancelled if cancellation was recorded, without automatic replay.
Operators must investigate repeated failures and decide whether to submit new work.
The worker's in-process timers cannot detect or stop a blocked JavaScript event loop.
The supervisor must probe the worker's `/health/live` endpoint with a finite request timeout and forcibly terminate a nonresponsive process within its configured recovery budget.
Measure that budget from the last confirmed healthy response, including probe cadence, timeout and kill grace, and wait for confirmed exit before replacement.
A thirty-second lease or healthy process heartbeat is never permission to replay a possibly executing handler.
A database readiness failure alone does not prove an unresponsive event loop and must not trigger this watchdog action.
Deployments without this independent process supervision cannot claim bounded recovery for uncooperative handler code.
