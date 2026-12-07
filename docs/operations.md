# Persistence and operations

This document covers the data the service keeps, how it is stored, and how an installation runs.

## Stores

| Store | Holds | Required |
| --- | --- | --- |
| Postgres | Everything durable. | Yes. |
| Redis | Event fan-out only. | Only with events on. |
| Host secret | The sealing key. | Yes. |

## Tables

| Table | Owner | Holds |
| --- | --- | --- |
| `installation_revision` | Persistence | One counter. |
| `deployments` | Identity | Deployments from bootstrap. |
| `trusted_sites` | Identity | Site content URL, bound site ID, enabled. |
| `operators` | Identity | Named and bound operator identities. |
| `identities` | Identity | Identity, display name, last verified Tableau sign-in. |
| `sign_in_transactions` | Identity | Tableau sign-in state, PKCE verifier, nonce, expiry. |
| `sign_in_sessions` | Identity | Sign-in cookie hash, identity, expiry. |
| `restore_tokens` | Identity | Restore cookie hash, sign-in session, expiry. |
| `app_sign_ins` | Identity | App sign-in transaction, proof hash, completion code hash, expiry. |
| `app_sessions` | Identity | Bearer hash, kind (`app` or `operator`), identity, app ID, attribution, location, expiry. |
| `operator_sign_ins` | Identity | Operator sign-in transaction in loopback or popup mode, PKCE challenge, consent and code hashes. |
| `apps` | Identity | App registry. |
| `definitions` | Connections | Connection definitions. |
| `definition_secrets` | Connections | Sealed application client secrets, signing keys and inbound verification secrets with authority generations. |
| `connections` | Connections | Owner-bound sealed source credentials, derived tokens and credential generations. |
| `connect_transactions` | Connections | Provider OAuth state, PKCE verifier, definition generation. |
| `jobs` | Jobs | Jobs and inputs. |
| `job_results` | Jobs | Results, deleted on expiry. |
| `audit` | Persistence | Operator and recovery actions, with no secret values. |
| `metric_buckets` | Operations | Bounded cumulative minute snapshots keyed by process restart identity and finite dimensions. |
| `process_heartbeats` | Operations | API/worker start identity, last heartbeat and safe process observations. |
| `schema_migrations`, `schema_migrations_lock` | Persistence | Applied migrations and the migration lock. |

## Migrations

The ordered migration registry in `src/persistence/migrations/index.ts` is the schema source of truth.
It includes the initial schema, app sign-in loopback delivery and connection requested-scope snapshots.
The `migrate` role runs pending migrations and exits; API and worker roles require the exact known migration history and refuse schemas behind or ahead of their binary.
Schema changes use a stopped rollout: stop every API and worker process, run the new release's migrate role once, then start only that matching release.
Do not overlap older writers with the requested-scope migration or perform a rolling mixed-binary schema upgrade.
Previously released binaries cannot be retroactively made to reject a newer schema, so the host rollout must keep them stopped.
Started pending provider setups lacking a requested-scope snapshot are invalidated by migration and must be restarted.
A binary rollback after schema migration requires restoring a compatible database backup; starting an older binary against the migrated database is unsupported.

## Postgres TLS

The service connects to Postgres with TLS and verifies the server certificate.
The CA certificate is given through the `DATABASE_CA_CERT` setting, as inline PEM or a file path, when the server's certificate is not signed by a public CA.
A self-signed server certificate can be pinned the same way.
When the certificate is issued to a host name other than the one in `DATABASE_URL`, as on hosts that present an internal name behind a public endpoint, set `DATABASE_TLS_SERVER_NAME` to the name the certificate is issued to.
The certificate is then checked against that name instead of the URL host; the chain is still verified.
There is no setting that turns verification off.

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

   On Storage schema version 2, also inventory credentials that an operator has enrolled for an author who has yet to finish creating the workspace.

   ```sql
   SELECT DISTINCT credential.value->>'keyId' AS key_id
   FROM storage_control.login_requests AS request
   CROSS JOIN LATERAL jsonb_each(request.credentials) AS credential
   ORDER BY key_id;
   ```

3. If the installation issued TDAS download links for Local, S3 or GCS Files under the retiring key, keep it readable for seven days after the last API process stopped issuing links with it.
   Each grant lives in its URL, outside the database inventory.
   Earlier TDAS versions issued S3 and GCS URLs signed with provider credentials, which the provider validates until expiry.
4. Remove an old key from the running installation only after the core count reaches zero, every Storage database has been checked and no longer needs that key, and all TDAS Files links issued under it have expired.
   Keep the keys required by retained backups with their recovery materials.

Job inputs, results and progress are app data and are stored as ordinary rows, covered by the database's own protection at rest.

## Maintenance

Every 60 seconds the worker recovers expired Job leases and deletes expired transactions, sessions, Job results and Job records in batches of 500.

## Health

`GET /health/live` reports the process is up.
`GET /health/ready` reports the database is reachable, the schema is current and, with events on, the event bus is connected; any failing check answers 503.
The worker role serves the same two routes on its own port, `WORKER_HEALTH_PORT`, and reports ready when the database is reachable and maintenance has run within the last three intervals plus 30 seconds.

## Telemetry maintenance

API and worker processes publish heartbeats every 15 seconds, with a unique ID per process start.
API and worker collectors flush cumulative minute snapshots every 10 seconds, retrying identical sequence numbers idempotently.
The worker retains metric snapshots for seven days plus one minute and heartbeat evidence for seven days plus one minute and 45 seconds before pruning in bounded batches.
Status displays processes observed within the last 24 hours; this presentation window does not shorten retained metric coverage evidence.
No native request waits for a synchronous metric write.
[Metrics](metrics.md) defines counters, histogram merging, freshness, bounded buffers and crash loss.

## Backup

Ordinary Postgres backups apply.
Restoring an older backup loses the interval since the backup; sessions issued in that interval stop working and users sign in again.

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
| `PUBLIC_ORIGIN` | From bootstrap | The service's own HTTPS origin; HTTP is allowed on loopback. When it is set in both places the two must match. |
| `CONSOLE_ENABLED` | false | Serve the optional same-origin operator console. |
| `TOOLS_HTML_ENABLED` | true | Serve the HTML documentation pages under `/v1/tools` (see [API](api.md#discovery-and-release-assets)); `false` omits them, their discovery links and the catalog's guide links. |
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

Every setting is validated at startup, and a failure lists every bad field with its rule and no value.

### API shutdown

The API stops accepting new work and closes live event streams when shutdown starts.
Existing native requests may finish for ten seconds; remaining HTTP connections are then closed so an indefinitely streaming provider cannot hold a restart open.
Closing a native connection aborts its upstream work; shutdown never retries that business request.
Clients must treat a response interrupted by shutdown as an unknown provider outcome.
