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
| `worker` | `node dist/main.js worker` | Runs Jobs; scale it to at least one dyno. |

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

Once the core settings are in place, deploy the application and scale the web and worker processes.

```sh
git push heroku main
heroku ps:scale web=1 worker=1 -a <app>
```

Check that `GET /health/ready` returns HTTP 200 on the public origin and that `/v1/discovery` lists the expected installation resources.
The release log records the migration result. [Heroku release phase](https://devcenter.heroku.com/articles/release-phase)

## Releases and migrations

The `release` process runs while the previous release's dynos are still serving.
That is safe for a release with no new migrations, because `migrate` then applies nothing.
A release that adds migrations needs the stopped rollout that [migrations](operations.md#migrations) describe:

```sh
heroku maintenance:on -a <app>
heroku ps:scale web=0 worker=0 -a <app>
git push heroku main
heroku ps:scale web=1 worker=1 -a <app>
heroku maintenance:off -a <app>
```

Do not use preboot for such a release, since it overlaps the old and new dynos.
A rollback across a migration needs a compatible database backup (`heroku pg:backups`), not `heroku rollback` alone.

## Relational Storage

Point `STORAGE_DATABASE_URL` at a separate PostgreSQL database reachable from the web dynos and the one-off initialization dyno.
The Storage host determines how workspace logins are created.

| Storage host | Provisioning | Who creates workspace logins |
| --- | --- | --- |
| External PostgreSQL with a Storage database owner that can create roles | `create` (default) | TDAS creates the workspace logins when an authorized author requests a workspace. |
| Heroku Postgres with custom credentials | `supplied` | An operator with database management access creates the three named credentials and enrolls them in TDAS. The author needs only a Tableau identity with workspace creation access. |

For a Heroku-hosted Storage database, choose a plan with custom credentials.
Essential provides only the default credential.
Attach the separate database as `STORAGE_DATABASE` so Heroku maintains `STORAGE_DATABASE_URL`.
See [Heroku Postgres credentials](https://devcenter.heroku.com/articles/heroku-postgresql-credentials).

For initial setup on an existing TDAS installation, record the current web dyno count and scale web to zero.
Set the chosen Storage URL and mode and configure the Storage host’s verified TLS settings with `STORAGE_DATABASE_CA_CERT` and, if needed, `STORAGE_DATABASE_TLS_SERVER_NAME`.
Run the initializer against that database, then restore the previous web dyno count.
Workers use the core database and can keep running during a Storage-only change.

```sh
heroku run -a <app> -- node dist/main.js storage-init
```

For an existing Storage database, follow the [upgrade procedure](storage.md#upgrade-an-existing-storage-installation).
The [Storage guide](storage.md#deploy) covers the host grants, workspace requests and operator login enrollment.

## Files

A dyno's disk is ephemeral and not shared between dynos, so the `local` Files backend does not work on Heroku.
Use the `s3` or `gcs` backend; see [Files configuration](files.md#configuration).

## Events

Events are optional and need `REDIS_URL`.
The service verifies the Redis server certificate, and Heroku's own key-value add-on presents a self-signed certificate that does not verify, so leave events off or use a Redis whose certificate does.

## Limits on Heroku

- The router ends a request that sends no response within 30 seconds.
  For long-running work, the deployment can register a [Job handler](jobs.md) that the worker executes after the HTTP request completes.
- A long-lived response must send data at least every 55 seconds; the event stream's 25-second heartbeat keeps it open.
- Heroku restarts a crashed dyno, but it does not probe the worker's `/health/live` endpoint.
  A worker whose event loop is blocked is not stopped, so Heroku does not give the bounded recovery that [worker supervision](running.md#worker-supervision) asks for.
  Monitor the worker and restart it with `heroku ps:restart worker -a <app>` if it stops responding.
- Dynos restart at least once a day.
  Heroku sends `SIGTERM` and stops the dyno 30 seconds later, which covers the API's ten-second [shutdown](operations.md#api-shutdown).
