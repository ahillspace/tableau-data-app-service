# Heroku

How to run an installation on Heroku with the repository's `Procfile`.
Everything here is ordinary [configuration](operations.md#configuration); Heroku needs no code of its own.
Read [running](running.md) first; this page covers only what differs on Heroku.
`<app>` stands for the Heroku app name throughout.

## Build and process types

The Node.js buildpack installs the dependencies, runs `npm run build` and starts the process types in the `Procfile`:

| Process type | Command | Role |
| --- | --- | --- |
| `release` | `node dist/main.js migrate` | Runs pending migrations before each release starts. |
| `web` | `node dist/main.js api` | The API, listening on the `PORT` Heroku assigns. |
| `worker` | `node dist/main.js worker` | Runs Jobs; scale it to at least one dyno. |

`engines.node` in `package.json` selects Node 26.

```sh
heroku create <app>
heroku buildpacks:set heroku/nodejs -a <app>
git push heroku main
heroku ps:scale web=1 worker=1 -a <app>
```

## Configure

Heroku has no files to mount, so every setting is a config var.
`BOOTSTRAP` takes the bootstrap JSON itself as well as a path (see [Configure](running.md#configure)):

```sh
heroku config:set -a <app> \
  PUBLIC_ORIGIN=https://<app-origin> \
  SEALING_KEYS="{\"current\":\"k1\",\"keys\":{\"k1\":\"$(openssl rand -base64 32)\"}}" \
  BOOTSTRAP="$(cat bootstrap.json)"
```

`PUBLIC_ORIGIN` is the app's `herokuapp.com` origin or its custom domain.
The bootstrap JSON holds no secrets; the sealing keys do, so keep them out of shell history and back them up outside Heroku.
`TOOLS_HTML_ENABLED=false` serves no HTML documentation pages from the API.

## Postgres

A Heroku Postgres add-on sets `DATABASE_URL`, and Heroku updates it when the credentials rotate.
The service always uses TLS and always verifies the server certificate.
Heroku Postgres certificates are not issued by a public CA and name the database's internal host, so pin the certificate and the name it is issued to:

```sh
url=$(heroku config:get DATABASE_URL -a <app>)
hostport=$(node -e 'const u=new URL(process.argv[1]);process.stdout.write(`${u.hostname}:${u.port||5432}`)' "$url")
cert=$(echo | openssl s_client -starttls postgres -connect "$hostport" -showcerts 2>/dev/null | awk '/BEGIN CERT/,/END CERT/')
name=$(printf '%s\n' "$cert" | openssl x509 -noout -ext subjectAltName | sed -n 's/.*DNS:\([^,]*\).*/\1/p')
heroku config:set -a <app> DATABASE_CA_CERT="$cert" DATABASE_TLS_SERVER_NAME="$name"
unset url cert
```

Inspect the fetched certificate before trusting it.
If Heroku replaces the database server, connections fail certificate verification until the new certificate is pinned the same way.
See [Postgres TLS](operations.md#postgres-tls).

To share one database with other applications, set `DATABASE_SCHEMA` to a schema of the service's own, such as `tdas`.
Every connection then resolves names only in that schema, and the `release` process creates it on the first migration.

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

Storage needs its own PostgreSQL database, from a second Heroku Postgres add-on attached as `STORAGE_DATABASE` so that Heroku sets `STORAGE_DATABASE_URL` and keeps it current.
Heroku Postgres does not let the database owner create roles, so use `STORAGE_ROLE_PROVISIONING=supplied` and a plan that supports [custom credentials](https://devcenter.heroku.com/articles/heroku-postgresql-credentials).
Stop the roles first, since the API must not start against a Storage database that `storage-init` has not prepared:

```sh
heroku ps:scale web=0 worker=0 -a <app>
heroku addons:create heroku-postgresql:<plan> --as STORAGE_DATABASE -a <app>
heroku pg:wait -a <app>
```

Fetch `cert` and `name` as for the core database, from `STORAGE_DATABASE_URL`, then pin them, run `storage-init` once as a one-off dyno and start the roles again:

```sh
heroku config:set -a <app> STORAGE_ROLE_PROVISIONING=supplied \
  STORAGE_DATABASE_CA_CERT="$cert" STORAGE_DATABASE_TLS_SERVER_NAME="$name"
heroku run -a <app> -- node dist/main.js storage-init
heroku ps:scale web=1 worker=1 -a <app>
```

The operator creates each workspace's logins with `heroku pg:credentials:create`, as the [Storage deployment instructions](storage.md#deploy) describe.

## Files

A dyno's disk is ephemeral and not shared between dynos, so the `local` Files backend does not work on Heroku.
Use the `s3` or `gcs` backend; see [Files configuration](files.md#configuration).

## Events

Events are optional and need `REDIS_URL`.
The service verifies the Redis server certificate, and Heroku's own key-value add-on presents a self-signed certificate that does not verify, so leave events off or use a Redis whose certificate does.

## Limits on Heroku

- The router ends a request that sends no response within 30 seconds.
  Run long provider calls as [Jobs](jobs.md) on the worker instead of native requests.
- A long-lived response must send data at least every 55 seconds; the event stream's 25-second heartbeat keeps it open.
- Heroku restarts a crashed dyno, but it does not probe the worker's `/health/live` endpoint.
  A worker whose event loop is blocked is not stopped, so Heroku does not give the bounded recovery that [worker supervision](running.md#worker-supervision) asks for.
  Monitor the worker and restart it with `heroku ps:restart worker -a <app>` if it stops responding.
- Dynos restart at least once a day.
  Heroku sends `SIGTERM` and stops the dyno 30 seconds later, which covers the API's ten-second [shutdown](operations.md#api-shutdown).
