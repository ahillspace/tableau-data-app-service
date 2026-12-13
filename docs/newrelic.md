# New Relic NerdGraph reporting

`newrelicProvider` provides `newrelic.accounts.get` and `newrelic.nrql.aggregate`.
Choose exactly one of `newrelic-us-user-key`, `newrelic-eu-user-key` or `newrelic-jp-user-key` and bind the matching `region` in operation settings.
An omitted region defaults to US; binding validation rejects an effective region whose destination is absent from the definition, and existing incompatible bindings are unavailable.
Their trusted origins are `https://api.newrelic.com`, `https://api.eu.newrelic.com` and `https://api.jp.newrelic.com`, respectively, with requests to `/graphql`.
Use a New Relic user API key, placed by the connection engine in `API-Key`; ingest/license keys are not substitutes.
The user's roles and account permissions still control reporting authority.
See [NerdGraph requirements and regional endpoints](https://docs.newrelic.com/docs/apis/nerdgraph/get-started/introduction-new-relic-nerdgraph/).

Bind a positive `accountId`, allowed `eventTypes`, aggregate `attributes` and optional `facets` in settings.
Defaults permit only Transaction events and duration, with no facets.
Do not allow user identifiers, raw log messages or sensitive fields as facets.
Inputs cannot change account, region, credentials, GraphQL documents or arbitrary NRQL.
Account reads return only ID and name.

The reporting input specifies an allowed event type, `count`, `average`, `sum`, `min` or `max`, an aggregate attribute where applicable, optional allowed facet, integer epoch-second `since`/`until`, and `limit`.
The package generates a SELECT aggregate named measurement, bounds the ordered window to seven days and caps rows at 1,000 (default 100).
Identifiers are validated and quoted; arbitrary statements and raw event extraction are unavailable.
NerdGraph uses a five-second query timeout and no automatic replay or asynchronous continuation.
A response filling the requested row limit sets `limitReached`, which is a truncation warning rather than a pagination cursor.
See [NerdGraph NRQL](https://docs.newrelic.com/docs/apis/nerdgraph/examples/nerdgraph-nrql-tutorial/) and [NRQL syntax](https://docs.newrelic.com/docs/nrql/nrql-syntax-clauses-functions/).

GraphQL data plus errors is explicitly partial, and an error-only envelope is explicitly error.
Messages are replaced with a fixed safe description so provider errors cannot expose query text or credentials.
Missing requested account/report data without an error fails instead of becoming an empty successful result.
Confirmed partial account identity and result rows are retained when GraphQL supplies them.
HTTP failures and 429 use the shared bounded status/Retry-After contract without retries; JSON is capped at 8 MiB.

Native NerdGraph queries remain available at the fixed regional destination under service policy and the user key's actual permissions.
The user key can authorize broader GraphQL operations, so operator policy must restrict any native mutation exposure separately.
This named package does not ingest events, mutate entities, perform data exports or send query results to external recipients.
Timeouts and provider limits remain relevant even for local bounds; see [NRQL rate limits](https://docs.newrelic.com/docs/nrql/using-nrql/rate-limits-nrql-queries/).

`test/newrelic.test.ts` has synthetic tests covering the six real regional-template/operation combinations, regional binding compatibility, generated request custody, GraphQL partial/error behavior, missing data, account mismatches and allowlists.
No real user key, account access or NerdGraph query was exercised.
