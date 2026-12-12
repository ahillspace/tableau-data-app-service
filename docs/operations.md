# Persistence and operations

This document covers the data the service keeps, how it is stored, and how an installation runs.

## Stores

| Store | Holds | Required |
| --- | --- | --- |
| Postgres | Core identities, sessions, connection definitions and sealed credentials, Jobs and results, audit records and operational metrics. | Yes. |
| Storage Postgres | Workspace data and schemas, access grants, sealed role credentials, migration journals and Storage control records. | When relational Storage is enabled, including for Files. |
| Files backend | File contents, object metadata and logical bucket markers in one S3-compatible bucket, GCS bucket or persistent local directory. | When Files is enabled. |
| Redis | Event fan-out only. | Only with events on. |
| Host secret | Sealing keys and database credentials, plus the connected app secrets for group checks and the automation token for Heroku when enabled. | Yes. |

## Tables

These tables belong to the core database.

| Table | Owner | Holds |
| --- | --- | --- |
| `installation_revision` | Persistence | One counter. |
| `deployments` | Identity | Deployments from bootstrap. |
| `trusted_sites` | Identity | Site content URL, bound site ID, enabled. |
| `operators` | Identity | Named and bound operator identities. |
| `admission_policy` | Identity | The active revision of the installation access policy. |
| `admission_bindings` | Identity | Exact usernames bound to verified Tableau accounts within a deployment and site. |
| `admission_delegations` | Identity | One ID per author for uninterrupted access to delegated work. Withdrawal ends the ID even if access later returns. |
| `admission_decisions` | Identity | Short-lived group decisions by identity, policy revision and expiry. |
| `identities` | Identity | Identity, display name, last verified Tableau sign-in. |
| `sign_in_transactions` | Identity | Tableau sign-in state, PKCE verifier, nonce, expiry. |
| `sign_in_sessions` | Identity | Sign-in cookie hash, identity, expiry. |
| `restore_tokens` | Identity | Explicit restore token hash, sign-in session, expiry. |
| `app_sign_ins` | Identity | App sign-in transaction, proof hash, completion code hash, expiry. |
| `app_sessions` | Identity | Bearer hash, kind (`app` or `operator`), identity, app ID, attribution, location, expiry. |
| `operator_sign_ins` | Identity | Operator sign-in transactions for the CLI loopback, browser popup and console, with proof and consent fields. |
| `apps` | Identity | App registry. |
| `definitions` | Connections | Connection definitions. |
| `definition_secrets` | Connections | Sealed application client secrets, signing keys and inbound verification secrets with authority generations. |
| `connections` | Connections | Owner-bound sealed source credentials, derived tokens and credential generations. |
| `connect_transactions` | Connections | Provider OAuth state, PKCE verifier, definition generation. |
| `jobs` | Jobs | Jobs and inputs. |
| `job_results` | Jobs | Results, deleted on expiry. |
| `audit` | Persistence | Operator and recovery actions, with no secret values. |
| `metric_snapshots` | Operations | Bounded cumulative minute snapshots keyed by process restart identity and finite dimensions. |
| `process_heartbeats` | Operations | API/worker start identity, last heartbeat and safe process observations. |
| `schema_migrations`, `schema_migrations_lock` | Persistence | Applied migrations and the migration lock. |

## Migrations

The ordered migration registry in `src/persistence/migrations/index.ts` owns the core schema.
It includes the initial schema, app sign-in loopback delivery and connection requested-scope snapshots.
The `migrate` role runs pending migrations and exits; API and worker roles require the exact known migration history and refuse schemas behind or ahead of their binary.
Schema changes use a stopped rollout: stop every API and worker process, run the new release's migrate role once, then start only that matching release.
Do not overlap older writers with the requested-scope migration or perform a rolling mixed-binary schema upgrade.
Keep previous releases stopped because an older binary can ignore a newer schema or admission policy.
The core migration initializes the trusted-site default.
For restricted access, [activate the host policy](identity.md#activate-or-roll-back-a-policy) before resuming traffic.
Every API and worker needs settings matching the active revision.
Started pending provider setups lacking a requested-scope snapshot are invalidated by migration and must be restarted.
Supply the sealing keys for existing stored credentials to the migrate role.
The OAuth renewal metadata migration reads connected OAuth grants with a known expiry in bounded batches and preserves their authorization time and credentials.
An unreadable relevant credential fails the entire migration transaction without recording the migration or keeping partial changes.
Resolve the stored-credential or sealing-key failure and rerun the migration before restarting replicas.
Existing connected grants do not need reauthorization for this upgrade.
A binary rollback after schema migration requires restoring a compatible database backup; starting an older binary against the migrated database is unsupported.

For relational Storage, `storage-init` initializes or upgrades the dedicated database's control schema and checks its role provisioning mode.
Workspace owners apply their own SQL migrations separately through the Storage API or CLI.
See the [Storage upgrade procedure](storage.md#upgrade-an-existing-storage-installation) and [workspace migration rules](storage.md#roles-and-revisions).

## HTTPS response policy

Every API response carries `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, including errors, streams, native responses and mounted service routes.
TDAS removes provider HSTS fields from native responses and carrier metadata so they cannot override this policy.
After a browser receives HSTS over valid HTTPS, it requires secure connections to that host for two years, including its subdomains under `includeSubDomains`, as defined by [RFC 6797](https://www.rfc-editor.org/rfc/rfc6797#section-6.1).
Choose an HTTPS hostname whose subdomains can all support HTTPS before using it for TDAS.
The `preload` directive does not submit the hostname to a browser preload list or establish that it has been accepted.

## Postgres TLS

The core and Storage databases each use TLS with server certificate verification.
The CA certificate is given through the `DATABASE_CA_CERT` setting, as inline PEM or a file path, when the server's certificate is not signed by a public CA.
A self-signed server certificate can be pinned the same way.
When the certificate is issued to a host name other than the one in `DATABASE_URL`, as on hosts that present an internal name behind a public endpoint, set `DATABASE_TLS_SERVER_NAME` to the name the certificate is issued to.
The certificate is then checked against that name instead of the URL host; the chain is still verified.
There is no setting that turns verification off.
The dedicated Storage database has its own `STORAGE_DATABASE_CA_CERT` and `STORAGE_DATABASE_TLS_SERVER_NAME` settings.

## Sealing key

The sealing key is a 256-bit key given to the process through the `SEALING_KEYS` setting, as JSON naming the current key ID and each key's base64 value:

```json
{ "current": "k1", "keys": { "k1": "<base64 of 32 bytes>" } }
```

Key IDs are 1 to 64 characters of letters, digits, `.`, `_` and `-`.
Each sealed value names the key that opens it.
Add the new key to every process's key ring before any writer starts using it as the current key.
Keep existing keys readable throughout rotation.

1. Switch all writers to the new current key, then run `tdas-admin reseal` against the core database.
   It reseals definition secrets and connection credentials with a compare-and-swap so concurrent writes win.
   The `remaining` count covers those two tables.
   The command is safe to resume and exits with status 1 if old-key rows remain.
2. For each existing Storage database, including one whose service is temporarily disabled, run the following inventory as its administrator.
   Retain every listed key in `SEALING_KEYS` for as long as a workspace or pending login request uses it.
   Workspace creation seals role passwords and the journal proof in that database, and the core reseal command has no access to them.

   ```sql
   SELECT DISTINCT credential.value->>'keyId' AS key_id
   FROM storage_control.workspaces AS workspace
   CROSS JOIN LATERAL jsonb_each(workspace.credentials) AS credential
   ORDER BY key_id;
   ```

   On Storage schema version 2 and later, also inventory credentials that an operator has enrolled for an author who has yet to finish creating the workspace.

   ```sql
   SELECT DISTINCT credential.value->>'keyId' AS key_id
   FROM storage_control.login_requests AS request
   CROSS JOIN LATERAL jsonb_each(request.credentials) AS credential
   ORDER BY key_id;
   ```

   On version 4 with Heroku automation, include the credentials of prepared requests awaiting activation.

   ```sql
   SELECT DISTINCT credential.value->>'keyId' AS key_id
   FROM storage_control.host_operations AS operation
   CROSS JOIN LATERAL jsonb_each(operation.credentials) AS credential
   ORDER BY key_id;
   ```

3. If the installation issued TDAS download links for Local, S3 or GCS Files under the retiring key, keep it readable for seven days after the last API process stopped issuing links with it.
   Each grant lives in its URL, outside the database inventory.
   Earlier TDAS versions issued S3 and GCS URLs signed with provider credentials, which the provider validates until expiry.
4. Remove an old key from the running installation only after the core count reaches zero, every Storage database has been checked and no longer needs that key, and all TDAS Files links issued under it have expired.
   Keep the keys required by retained backups with their recovery materials.

Job inputs, results and progress are app data and are stored as ordinary rows, covered by the database's own protection at rest.

## Maintenance

The worker checks for expired Job leases before claiming due work in each polling cycle.
Its separate maintenance pass runs at startup and every 60 seconds, deleting expired transactions, sessions, Job results and Job records in batches of 500.

## Health

`GET /health/live` reports the process is up.
`GET /health/ready` returns an empty body with HTTP 200 when the database is reachable, the schema is current and, with events on, the event bus is connected.
Any failing check answers 503 with an empty body.
Public readiness reveals no individual checks or dependency details.
Use the authenticated operator status API for observations.
The internal worker listener serves the same two paths on `WORKER_HEALTH_PORT` and retains detailed readiness checks.
It reports ready when the database is reachable and maintenance has run within the last three intervals plus 30 seconds.
For optional services, use `tdas storage status` to check Storage readiness and signed-in discovery to check Files availability.
When [Heroku automation](heroku.md) is configured, check the worker heartbeat, last verified inventory, remaining capacity and blocked operations separately.
A healthy Jobs worker alone does not establish that the host can provision new logins.
Files checks workspace access during discovery and reports backend errors when a caller performs an object operation.

## Telemetry maintenance

API and worker processes publish heartbeats every 15 seconds, with a unique ID per process start.
API and worker collectors flush cumulative minute snapshots every 10 seconds, retrying identical sequence numbers idempotently.
The worker retains metric snapshots for seven days plus one minute and heartbeat evidence for seven days plus one minute and 45 seconds before pruning in bounded batches.
Status displays processes observed within the last 24 hours; this presentation window does not shorten retained metric coverage evidence.
No native request waits for a synchronous metric write.
[Metrics](metrics.md) defines counters, histogram merging, freshness, bounded buffers and crash loss.

## Backup

Back up the core database and retain the sealing keys needed to read it.
Restoring an older backup loses changes made after it, including newly issued sessions whose users must sign in again.
For Storage, coordinate the core identity records, dedicated database and PostgreSQL roles at a common recovery point.
For Files, also back up the configured bucket or local root, including its metadata, at a compatible recovery point.
See [Storage recovery](storage.md#operations-and-recovery) and [Files configuration](files.md#configuration).

## Configuration

Host configuration is limited to what the service cannot get any other way.
An empty value counts as unset.

| Setting | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Required | Postgres connection, `postgres://` or `postgresql://`. |
| `DATABASE_CA_CERT` | None | CA for Postgres, as inline PEM or a file path. |
| `DATABASE_TLS_SERVER_NAME` | URL host | Host name the Postgres certificate must be issued to, when it differs from the URL host (see [Postgres TLS](#postgres-tls)). |
| `SEALING_KEYS` | Required | [Sealing keys](#sealing-key). |
| `DATABASE_SCHEMA` | Server default | One schema of the service's own for its tables, such as `tdas`, when the database is shared; lowercase letters, digits and `_`, not starting with `pg_`. Every connection resolves names only there, and `migrate` creates it. |
| `BOOTSTRAP` | Required | The bootstrap JSON itself, or the path of a file holding it (see [identity](identity.md#bootstrap)); a value starting with `{` is read as JSON. |
| `TDAS_ADMISSION_POLICY` | All trusted sites | [Site-specific usernames or groups](identity.md#service-admission) as JSON. Changes require coordinated activation. |
| `TDAS_ADMISSION_VDS` | Unset | Secret JSON with the Tableau connected app and data source for each group-enabled site. |
| `PUBLIC_ORIGIN` | From bootstrap | The service's own HTTPS origin; HTTP is allowed on loopback. When it is set in both places the two must match. |
| `CONSOLE_ENABLED` | false | Serve the optional same-origin operator console. |
| `TOOLS_HTML_ENABLED` | false | Opt in with `true` to serve the HTML documentation pages under `/v1/tools` (see [API](api.md#discovery-and-release-assets)). Otherwise omit them, their discovery links and the catalog's guide links. |
| `REDIS_URL` | None | Redis for events, `redis://` or `rediss://`; events are off when unset. |
| `PORT` | 3000 | API role listening port. |
| `WORKER_HEALTH_PORT` | 3001 | Worker health routes port. |
| `SIGN_IN_LIMIT` | 604800 (7 days) | Seconds a Tableau sign-in lasts; overrides the bootstrap `signInLimit`. |
| `JOB_INPUT_CAP` | 104857600 (100 MiB) | Job input cap in bytes. |
| `JOB_RESULT_CAP` | 104857600 (100 MiB) | Job result cap in bytes. |
| `JOB_RUNTIME_CAP` | 86400 (24 hours) | Job runtime cap in seconds. |
| `JOB_RESULT_RETENTION` | 604800 (7 days) | Seconds a result is kept after the Job finishes. |
| `JOB_RECORD_RETENTION` | 2592000 (30 days) | Seconds a finished-Job record is kept. |
| `WORKER_CONCURRENCY` | 4 | Jobs each worker runs at once. |
| `UPSTREAM_CONNECT_TIMEOUT` | 10000 | Milliseconds to open an upstream connection. |
| `UPSTREAM_HEADERS_TIMEOUT` | 120000 | Milliseconds to wait for upstream response headers. |
| `UPSTREAM_IDLE_TIMEOUT` | 120000 | Milliseconds a stream may make no progress. |

Invalid core settings stop startup and identify the fields and rules without logging their values.
Settings for [Storage](storage.md#deploy) and [Files](files.md#configuration) are validated separately so a misconfigured optional service can report itself unavailable while other routes serve.

### API shutdown

The API stops accepting new work and closes live event streams when shutdown starts.
Existing native requests may finish for ten seconds; remaining HTTP connections are then closed so an indefinitely streaming provider cannot hold a restart open.
Closing a native connection aborts its upstream work; shutdown never retries that business request.
Clients must treat a response interrupted by shutdown as an unknown provider outcome.
