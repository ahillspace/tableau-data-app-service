# Tableau Data App Service

Tableau Data App Service (TDAS) lets a Data App call an external API after its viewer signs in with Tableau.
An operator sets up the connection and TDAS keeps the provider credentials on the server.
The app chooses the API path, fields and filters and decides what to show the viewer.

## Build your first Data App

Start with the [Slack Data App walkthrough](examples/slack/README.md#make-your-first-request).
With a connected Slack definition, you can identify the connected account, then change the request to list public channels.
For a second example, the [GitHub Data App](examples/github/README.md) shows pull requests and checks for a selected repository.

The [provider catalog](docs/presets.md) contains editable templates for configuring a connection.
Optional packages add named operations you can bind to a definition.
You can call a provider’s native API through the same definition when you need different data.

## Public preview readiness

Slack has been verified in live use by the project owner.
Salesforce Platform REST still needs a successful read from a published Tableau Data App before public release.
The [Salesforce acceptance check](docs/salesforce.md#verify-a-published-data-app) gives the exact steps and pass criteria.
Other catalog entries have the coverage listed in their individual guides.
See [verification](docs/verification.md#public-preview-verification) for the scope of the evidence.

## Explore the service

Open the [architecture guide](docs/architecture.md) for the running roles, component responsibilities and dependencies.
Download and open [the interactive guide](docs/specification.html) in a browser, or open `/v1/tools/specification.html` on an installation that serves HTML documentation.
Choose [System map](docs/specification.html#system) to trace a request through the deployment or [Modules](docs/specification.html#modules) to see what each component owns.

From an installation, open `/v1/discovery` to find CLI installation details, the browser SDK and sign-in guidance when HTML tools are enabled.
Use a signed-in SDK or CLI to read authenticated discovery for the provider catalog and the connections, operations and services the caller can use.
Opening discovery in a browser tab returns bootstrap information even after a browser sign-in.
See the [documentation index](docs/README.md) for provider guides, API contracts and end-to-end flows.

## Run your own installation

Use Node 26.13 or later within Node 26 and the [installation prerequisites](docs/running.md#prerequisites).

```sh
npm ci
npm run build
```

Configure the environment using [.env.example](.env.example) and supply the bootstrap JSON as a file or environment value as described in [Running](docs/running.md).
Run the `migrate` role before starting `api` and `worker`.
By default, anyone who signs in through a trusted Tableau site can use TDAS.
To limit the installation to named Tableau Cloud users or groups, [activate a policy](docs/identity.md#service-admission) before starting either process.
To enable the same-server operator console, set `CONSOLE_ENABLED=true` and open `/console`.
Set `TOOLS_HTML_ENABLED=true` to serve optional HTML guides and examples.
They are disabled by default.

The API and worker use Node 26, Fastify, Kysely and Postgres.
Deployments can register durable Jobs, enable provider events with Redis, or offer relational Storage and Files workspaces.
On [Heroku](docs/heroku.md), an optional worker can prepare database logins for authors on enabled sites.
Those authors need only their Tableau sign-in to create a private workspace.

## Verification

Run `npm test` with local Postgres and Redis installed.
The suite builds the service and exercises the API against synthetic Tableau and provider servers.
The [verification guide](docs/verification.md#not-verified-live) lists outstanding Tableau Cloud, Desktop and real-account acceptance checks.
[specification.json](specification.json) lists the sources used to build the offline guide.

This project is open source, is not affiliated with Tableau or Salesforce, and has no monetization plans.

## License

Tableau Data App Service is licensed under [Apache 2.0](LICENSE).
See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled dependencies.
