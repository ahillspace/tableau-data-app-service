# Heroku

How to run an installation on Heroku with the repository's `Procfile`.
Use the standard TDAS configuration with Heroku process types and config vars.
See the [installation guide](running.md) and [configuration reference](operations.md#configuration).
`<app>` stands for the Heroku app name throughout.

## Build and process types

The Node.js buildpack installs the dependencies and runs `npm run build`.
The `Procfile` defines these processes.

| Process type | Command | Role |
| --- | --- | --- |
| `release` | `node dist/main.js migrate` | Runs pending migrations before each release starts. |
| `web` | `node dist/main.js api` | The API, listening on the `PORT` Heroku assigns. |
| `worker` | `node dist/main.js worker` | Runs Jobs, maintenance and optional Storage enrollment with at least one dyno. |

`engines.node` in `package.json` selects Node 26.

```sh
heroku create <app>
heroku buildpacks:set heroku/nodejs -a <app>
```

## Configure

Before the first push, configure the app’s public origin, sealing keys, bootstrap JSON and core database.
The release process reads these settings before it can migrate the database.

- Set `PUBLIC_ORIGIN` to the HTTPS origin viewers will use.
- Set `BOOTSTRAP` to the bootstrap JSON described in [Configure](running.md#configure).
- Set `SEALING_KEYS` through the app’s Config Vars settings using the key format in [Sealing key](operations.md#sealing-key).
  Keep a protected backup of the key so later releases can open existing credentials.
- Set up the database connection below.

## Postgres

Provision a core PostgreSQL database before the first release.
A Heroku Postgres add-on supplies and rotates `DATABASE_URL`.
An external PostgreSQL host also works when the dynos can reach it and verify its certificate.

TDAS verifies both the certificate chain and the database hostname.
For Heroku Essential and Advanced databases on a Heroku buildpack stack, set `DATABASE_CA_CERT` to the stack CA bundle at `/usr/lib/ssl/certs/ca-certificates.crt`.
For other plans or hosts, obtain the appropriate CA or certificate pin from a trusted administrative source.
Set `DATABASE_TLS_SERVER_NAME` only if that source specifies a certificate hostname that differs from the URL host.
TDAS takes its TLS settings from these variables and removes SSL parameters from the connection URL.
See [Heroku Postgres connections](https://devcenter.heroku.com/articles/connecting-heroku-postgres) and [TDAS Postgres TLS](operations.md#postgres-tls).

To share one database with other applications, set `DATABASE_SCHEMA` to a schema of the service's own, such as `tdas`.
Every connection then resolves names only in that schema, and the `release` process creates it on the first migration.

## First release

Once the core settings are in place, deploy the application.
The following example uses the default [service admission](identity.md#service-admission) for trusted sites.
If restricting admission, [activate the policy](identity.md#activate-or-roll-back-a-policy) on a one-off dyno after core migration and before starting web and worker dynos.
For named users only, the command is `heroku run --exit-code -a <app> -- node dist/main.js admission-activate`.
For [Tableau Cloud group rules](identity.md#configure-tableau-cloud-groups), supply the protected verification JSON to `node dist/main.js admission-activate --verify-groups -` on the host's standard input.

```sh
git push heroku main
heroku ps:scale web=1 worker=1 -a <app>
```

Check that `GET /health/ready` returns HTTP 200 with an empty body on the public origin.
Sign in with the CLI and use `tdas discover --operator` to check the expected installation resources.
Anonymous `/v1/discovery` supplies only bootstrap installation information.
Follow the [server and browser client upgrade guidance](running.md#upgrade-the-server-and-browser-clients) for matching SDK copies and HTML opt-in.
The [release log](https://devcenter.heroku.com/articles/release-phase) records the core migration result.

## Releases and migrations

The `release` process runs while the previous release's dynos are still serving.
That is safe for a release with no new migrations, because `migrate` then applies nothing.
A release that adds migrations needs the [stopped rollout](operations.md#migrations) shown below.
Run any required Storage initialization or admission activation between the push and scaling the dynos up.

```sh
heroku maintenance:on -a <app>
heroku ps:scale web=0 worker=0 -a <app>
git push heroku main
heroku ps:scale web=1 worker=1 -a <app>
heroku maintenance:off -a <app>
```

Do not use preboot for such a release, since it overlaps the old and new dynos.
A rollback across a migration also needs a compatible database backup.

## Relational Storage

Use a dedicated PostgreSQL 16 or later database, separate from the core database.
Keep web and worker in one TDAS app.
The database host determines how TDAS obtains the three logins each workspace needs.

| Storage host | `STORAGE_ROLE_PROVISIONING` | Enrollment |
| --- | --- | --- |
| External PostgreSQL where the owner has `CREATEROLE` | `create` (default) | TDAS creates roles with [SQL](storage.md#deploy). |
| Host with a custom credential service | `supplied` | An operator [enrolls the logins](storage.md#logins-supplied-by-the-database-host) for each request. |
| Qualified classic Heroku Postgres in this app | `supplied` plus `STORAGE_HOST_AUTOMATION=heroku` | The worker prepares logins and the signed-in author activates the workspace. |

Leave all four automation settings below unset for the first two paths.
Heroku [Essential plans](https://devcenter.heroku.com/articles/heroku-postgresql-credentials) have no custom credentials.
Advanced uses a different command family that the automated adapter does not implement.

### Automatic enrollment on Heroku

**Live qualification is outstanding.**
The Heroku CLI 11.15.0 checks used a local transport with synthetic responses.
They establish command and output handling only.
No live plan, dyno, permission set or recovery path has been verified by this project.
Complete the [disposable target checks](#qualify-a-disposable-target) before enabling automation on the intended installation.
If any check fails, leave automation off.

Use a provisioned, writable classic Standard, Premium, Private or Shield database owned by the TDAS app.
[Standard-0](https://devcenter.heroku.com/articles/heroku-postgres-plans) is a candidate for testing.
Size the database for the actual workload, including the [connection budget](storage.md#deploy).
Heroku cautions that [many schemas can slow logical backups](https://devcenter.heroku.com/articles/connecting-heroku-postgres#multiple-schemas).
Check backup and restore time with representative workspace data.

#### Package the worker CLI

The repository's Node build does not include the Heroku CLI.
Install [the CLI](https://devcenter.heroku.com/articles/heroku-cli#install-with-npm) and Git in the deployment so the worker can run `heroku` from an empty temporary directory with a private home.
Use an absolute directory on the runtime `PATH`.
For example, in a deployment copy using the classic Node buildpack, run `npm install --save-exact heroku@11.15.0` as a production dependency and include the resulting manifest and lockfile.
Add `export PATH="$HOME/node_modules/.bin:$PATH"` to that deployment's [`.profile`](https://devcenter.heroku.com/articles/dyno-startup-behavior#profile-file-commands).
Check the built release in a one-off dyno before enabling the worker.

```sh
heroku run --exit-code -a <app> -- git --version
heroku run --exit-code -a <app> -- heroku --version
```

Confirm that the second command reports 11.15.0.
The adapter parses the classic CLI's text output.
Requalify changes to the CLI, its dependencies or the target plan before rollout.

#### Bind the app and database

Use the default owner credential for the separate Storage add-on.
Attach it as `STORAGE_DATABASE` so Heroku maintains `STORAGE_DATABASE_URL`.
From an authorized administrator's shell, use the app name and `jq` to list attachment names, app ID and Postgres add-on IDs without printing connection URLs.

```sh
heroku addons -a <app>
heroku apps:info --json -a <app> |
  jq '{appId: .app.id, databases: [.addons[] | select(.addon_service.name == "heroku-postgresql") | {name, id, owner: .app.id, plan: .plan.name}]}'
```

Match the `STORAGE_DATABASE` attachment to its add-on name and confirm the owning app UUID matches `appId`.
The worker checks [add-on information](https://devcenter.heroku.com/articles/platform-api-reference#add-on-info), owner connection details and the credential inventory.
It rejects a mismatched app or database.
Use the add-on UUID itself, distinct from its attachment ID and the core database ID.

Set these four [config vars](https://devcenter.heroku.com/articles/config-vars) together with `STORAGE_ROLE_PROVISIONING=supplied`.

| Setting | Value |
| --- | --- |
| `STORAGE_HOST_AUTOMATION` | `heroku` |
| `STORAGE_HEROKU_APP_ID` | TDAS app UUID |
| `STORAGE_HEROKU_ADDON_ID` | Storage add-on UUID |
| `STORAGE_HEROKU_TOKEN` | A dedicated, revocable Heroku API token supplied privately by the host administrator |

Grant only the permissions demonstrated to be necessary on the disposable target.
Only the worker invokes Heroku, but web, worker and one-off dynos all receive app config vars.
Classic buildpacks also have access at build time.
Treat everyone able to read those settings or deploy code as trusted with this authority.
Enter the token through protected config management and keep it out of arguments, logs, source files, Tableau sign-in and Data Apps.
Never attach workspace credentials to other apps.

Reserve the generated workspace login names for this TDAS installation.
The Heroku CLI operates by name, so it cannot detect a replacement between the worker's identity check and the command.
Keep automation disabled if other administrators or tools might create, replace, rotate or remove these logins while workers are running.
For manual intervention, follow the [recovery procedure](storage.md#recover-an-automated-operation).

### Initialize and enable Storage

1. On an existing app, record dyno counts and stop web and worker before changing the settings or running the [Storage upgrade](storage.md#upgrade-an-existing-storage-installation).
   Config var changes create releases and restart the app.
   Back up both databases before an upgrade.
   Review existing creator sites because an upgrade preserves site enablement.
2. Set `STORAGE_ROLE_PROVISIONING` to the selected mode and use the dedicated owner connection for `STORAGE_DATABASE_URL`.
   Configure `STORAGE_DATABASE_CA_CERT` and, if needed, `STORAGE_DATABASE_TLS_SERVER_NAME`.
   Require verified TLS from web, the initializer and any automated workers.
   Use the same sealing keys and active admission configuration on every replica.
3. Run the matching release's initializer with `heroku run --exit-code -a <app> -- node dist/main.js storage-init`.
   The normal release phase migrates only the core database.
   The initializer records the mode and any automation binding.
   The binding becomes fixed after the first reservation.
4. Restore the previous dyno counts after successful initialization.
   Run at least one worker for automation.
   Check status as an admitted TDAS operator before enabling a site.

```sh
tdas login --service https://service.example
tdas sites list
tdas storage status
```

Look for `state` equal to `available` and the intended `roleProvisioning`.
With automation, check `appId`, `addonId`, `heartbeatAt`, `lastVerifiedAt` and blocked operations under `automation`.
Confirm that `automation.ready` is true and `automation.capacity.availableWorkspaces` is positive.
A successful probe checks the target and inventory only.
It cannot establish write permissions, rotation or recovery.

Use the trusted site record's `id` from `tdas sites list` for `tdas storage enable <siteId>`.
This authorizes every admitted member of the site to request workspaces without individual approval.
It does not share workspace data.
Authors follow [the project walkthrough](storage.md#author-a-private-workspace) with a viewer sign-in.

### Qualify a disposable target

Use a separate disposable app with the intended stack, plan, CLI, credentials policy and PostgreSQL version.
Run setup and enable only a test site there.
Record the tested versions, effective permissions and outcomes without secrets.

- Confirm that TDAS has exclusive control of its generated login names, including during maintenance and recovery.
- Prove noninteractive inventory, create, URL retrieval, forced rotation and removal through the worker.
  Check for credential leaks in build, dyno and audit logs without copying secret-bearing output.
- Verify the owner can act as each role, the three scoped passwords authenticate over verified TLS and the logins cannot access core data or another workspace.
  Have an ordinary author create, migrate, write and read through GraphQL.
  Check that a second identity has no initial access.
- Interrupt the CLI, restart the worker, retry from the same project and verify one workspace with the creator as sole owner.
  Test loss of site access before activation and confirm cleanup preserves unrelated logins.
- Exercise capacity exhaustion, token replacement, unknown host outcomes, rotation during active sessions and interrupted cleanup after a confirmed purge.
  Require stable PostgreSQL role IDs through rotation, rejection of old passwords, termination of old sessions and verified removal before counting slots as free.
- Rehearse [coordinated recovery](#restore-a-storage-database) before approving use with real data.

### Capacity and troubleshooting

Heroku documents a [120-credential limit](https://devcenter.heroku.com/articles/heroku-postgresql-credentials#limits).
With only the default credential, 39 three-login workspaces would fit before reserving headroom.
TDAS keeps three slots free, leaving room for at most **38 workspaces** in that case.
Each reservation covers all three names and counts partial allocations only once.
Other credentials and pending cleanup reduce capacity.
Consult `automation.capacity.used`, `reserved` and `availableWorkspaces` before enabling more sites.

- If Storage is unavailable, check the dedicated URL, TLS, owner grants, initialized schema version and settings on every replica.
- If `automation.ready` is false, check the worker, CLI version, network, token, add-on ownership, default credential and inventory.
  A failed inventory, a heartbeat at least 60 seconds old or a last verification at least 90 seconds old prevents new reservations.
  Unrecognized output or a rotating credential can invalidate the inventory.
- If the host is full or unavailable, new automated requests return 503.
  Existing workspaces can keep serving, and accepted requests retain their IDs and last observed progress.
  If another administrator consumes reserved capacity, the worker can pause with `capacity-unavailable` until room is available again.
  Use the `revision` from the operation you reconciled and review any new failure before authorizing another attempt.
  Check the [operation recovery guide](storage.md#recover-an-automated-operation) before retrying blocked work.
- To rotate the automation token, replace `STORAGE_HEROKU_TOKEN` through protected config management and check that the worker verifies the same target and resumes outstanding work.
  Revoke the old token once the replacement is verified, or immediately on suspected compromise.
  Workspace ownership and database passwords are independent of the management token.

### Restore a Storage database

[Heroku PGBackups omits credentials](https://devcenter.heroku.com/articles/heroku-postgresql-credentials#caveats-and-considerations).
Follow the [Storage backup procedure](storage.md#restore) and retain protected records of role mappings and ownership evidence separately.
Restore privately with workers stopped.
Verify the app and add-on binding, role names and PostgreSQL object IDs, grants, login authentication, sealing keys and outstanding operations before enabling access.
An identical name on a replacement role or database does not establish ownership.
TDAS has no automatic procedure for remapping a restored database to new IDs.
If the binding or role identities changed, keep automation offline until a verified recovery is available.

## Files

A dyno's disk is ephemeral and not shared between dynos, so the `local` Files backend does not work on Heroku.
Use the `s3` or `gcs` backend and follow [Files configuration](files.md#configuration).

## Events

Events are optional and need `REDIS_URL`.
The service verifies the Redis server certificate, and Heroku's own key-value add-on presents a self-signed certificate that does not verify, so leave events off or use a Redis whose certificate does.

## Limits on Heroku

- The router ends a request that sends no response within 30 seconds.
  For long-running work, the deployment can register a [Job handler](jobs.md) that the worker executes after the HTTP request completes.
- A long-lived response must send data at least every 55 seconds.
  The event stream's 25-second heartbeat keeps it open.
- Heroku restarts a crashed dyno, but it does not probe the worker's `/health/live` endpoint.
  A worker whose event loop is blocked is not stopped, so Heroku does not give the bounded recovery that [worker supervision](running.md#worker-supervision) asks for.
  Monitor the worker and restart it with `heroku ps:restart worker -a <app>` if it stops responding.
- Dynos restart at least once a day.
  Heroku sends `SIGTERM` and stops the dyno 30 seconds later, which covers the API's ten-second [shutdown](operations.md#api-shutdown).
