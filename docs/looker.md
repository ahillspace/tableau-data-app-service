# Looker platform data apps

The `looker` package provides five operations for LookML discovery, dashboard metadata and bounded inline queries against Looker API 4.0.
It targets the Looker application API, including appropriately configured Looker (Google Cloud core) instances, rather than the Google Cloud instance-administration API or Looker Studio.
Each invocation makes one upstream request and never retries, follows an upstream URL, creates content or schedules deliveries.
Query execution can use warehouse resources and incur the connected database's normal costs.

## Bind one exact instance

Replace `https://tenant.invalid/api/4.0` in the selected template with the administrator's exact HTTPS API base before saving.
Set the same value in every named binding's `options.apiBase`.
Preserve any required explicit API port, including `:443` or an older `:19999` deployment.
Looker documents [instance API URL and port troubleshooting](https://docs.cloud.google.com/looker/docs/api-troubleshooting).
A custom domain is acceptable when explicitly configured; there is no tenant wildcard.
The native router's exact configured API allowlist remains the authority even though binding options accept different syntactically valid public instance names.
Changing a binding option cannot authorize a second host or bypass network policy.
Private deployments require separate operator-approved routing and private-host configuration.
Redirect responses remain native failures and are never followed with credentials.

## Preferred user OAuth

Use `looker-oauth` for an administrator-registered Looker OAuth application.
Set the registered public client GUID in `clientAuthentication.clientId`; this is distinct from a user's API login key pair.
Register the service's exact callback URI in Looker and configure any required embedded-domain allowlist entries.
The preset uses S256 PKCE, state managed by the service, JSON token requests and `cors_api` scope.
The scope enables the OAuth API flow; it does not replace Looker permissions, model access, database credentials, access filters or user attributes.

| Setting | Endpoint |
| --- | --- |
| Authorization | `https://UI_HOST/auth` |
| Code exchange and refresh | `https://API_HOST/api/token` |
| Named API base | `https://API_HOST/api/4.0` |

Replace both reserved UI/API placeholders independently, preserving their real ports.
The UI host and API host can differ.
The token endpoint is unversioned `/api/token`, not `/api/4.0/token`.
OAuth requests use `Authorization: Bearer ACCESS_TOKEN`, as in the [official OAuth SDK implementation](https://github.com/looker-open-source/sdk-codegen/blob/main/packages/sdk-rtl/src/oauthSession.ts).
The [OAuth guide](https://docs.cloud.google.com/looker/docs/api-cors) documents registration and the JSON code exchange; the SDK also shows JSON refresh requests containing the callback URI.
The preset sets `refreshRedirectUri: true`, so the service sends its canonical callback URI in JSON refresh requests as required by the official SDK contract.
The service maps expiry and replacement refresh tokens; revoked or expired grants require reconnecting.
The provider does not handle browser login cookies or expose tokens to the Data App.

## Pre-issued login access token

The `looker` template is a limited fallback for an operator-obtained, short-lived API access token.
The operator obtains it outside the Data App using the instance's server-side `POST /api/4.0/login` with `application/x-www-form-urlencoded` body fields `client_id` and `client_secret`.
These credentials are an API key pair belonging to a Looker user, not a Basic-auth password, Google service account or generic OAuth client-credentials grant.
Never put them in URL query parameters or in application source.
Only the returned `access_token` belongs in the service's sealed static token credential.
The template sends the literal `Authorization: token ACCESS_TOKEN` prefix required by the [login method](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/ApiAuth/login).
It does not store the key pair, perform login, infer token lifetime or automatically renew that static credential.
Honor the returned `expires_in` externally and replace the credential when it expires; a 401 is an error, not a re-login trigger.

Both templates default to personal ownership.
A shared definition deliberately uses one connected Looker identity for its configured audience; it does not reproduce each viewer's upstream identity.
The current upstream caller and Looker authorization remain authoritative.
No operation changes roles, permissions, user attributes or content access.

## Named operations

| Operation | Request and useful result |
| --- | --- |
| `looker.models.list` | GET `/lookml_models`; accessible model names and Explore names. |
| `looker.explores.get` | GET `/lookml_models/{model}/explores/{explore}`; dimensions, measures, filter fields and parameters. |
| `looker.dashboards.search` | GET `/dashboards/search`; one title-filtered `limit`/`offset` page ordered by ID. |
| `looker.dashboards.get` | GET `/dashboards/{id}`; title and tile query/Look identities without running them. |
| `looker.queries.run` | POST `/queries/run/json`; one plain JSON row array projected into a bounded result envelope. |

Metadata requests use fixed field projections and discard unexpected properties, including embed URLs.
Model discovery has no invented cursor or client pagination; it uses the upstream method's accessible-model list.
Dashboard search accepts SQL-LIKE title patterns such as `Sales%` using the upstream documented semantics.
Advance `offset` by the requested page limit; an empty or short page ends a scan.
Offset paging is not a snapshot, so concurrent content edits can affect completeness.
No returned links are followed.
See [models](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/LookmlModel/all_lookml_models), [Explore metadata](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/LookmlModel/lookml_model_explore), [dashboard search](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/Dashboard/search_dashboards) and [dashboard detail](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/Dashboard/dashboard).

## Query recipe

Attach `looker.queries.run` as a named binding with `options: { apiBase: "https://YOUR_API_HOST/api/4.0" }`.
Use model, Explore and field names discovered from the same connection.
The browser calls the existing bound Service SDK method:

```ts
const result = await service.capability("looker-api", "looker.queries.run", {
  model: "sales",
  explore: "orders",
  fields: ["orders.created_month", "orders.count"],
  filters: { "orders.status": "complete" },
  sorts: ["orders.created_month asc"],
  limit: 1000,
  timezone: "UTC",
});
```

The input uses Looker's filter-expression language, not SQL parameters.
Treat filter values as user-controlled data and let Looker enforce authorization.
The operation uses production models, enables cache reads when available and disables display formatting and visualization transformations.
It sends the numeric limit as the API's documented string field and requires 1-10,000 rows, default 1,000.
Raw SQL, unlimited `-1` limits, dynamic fields, actions, development-mode switching and arbitrary query configuration are excluded.
The result contains `rows`, `requestedLimit` and `limitReached`.
`limitReached` means the returned count reached the requested bound; it does not assert that another row exists or invent a continuation token.
For larger datasets, explicitly design separate filtered/time-window queries or use native asynchronous query APIs with appropriate lifecycle handling.
The service's bounded JSON decoder also rejects oversized decoded responses; a row bound does not guarantee a byte bound.
Plain JSON rows preserve upstream field keys without promising database-native type fidelity.
Query-row numbers that decode as integers outside JavaScript's safe integer range are returned as strings containing their original JSON number text, including nested values.
Keep these strings intact when matching IDs.
Safe integers and numbers that decode with a fractional part remain numbers.
Booleans, nulls and existing strings retain their JSON types.
The [inline query reference](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/Query/run_inline_query) also documents recommended `json_bi` metadata output and asynchronous alternatives for native use.
Use `service.fetch` for other allowed Looker paths and formats when needed; CSV, XLSX, rendering, signed embedding and query-task polling have different response/lifecycle requirements and are not named operations here.
HTTP failures, 429 responses, malformed JSON and invalid envelopes return normalized provider errors with no automatic retry or empty-success fallback.
A lost response does not prove that a submitted warehouse query never executed.

## Looker Studio is separate

The current official [Data Studio API guide](https://developers.google.com/data-studio/integrate/api), formerly linked under Looker Studio, describes searching and managing report/data-source assets.
It requires a Google Workspace or Cloud Identity organization and administrator authorization with Google OAuth credentials.
It does not document a general report-row query API equivalent to Looker's LookML query endpoint.
This package therefore does not send Looker tokens to Google asset APIs or claim Studio report data access.
For an asset-management application, configure that API and its Google authorization separately; use the underlying data-source provider for analytical rows.
The Studio Linking API and community connector mechanisms are distinct from server-side report-data reads.

## Verification and limits

Synthetic tests capture all five operations' request paths, field projections, API ports, JSON query body and both credential placements.
They exercise malformed envelopes, HTTP authorization failures, rate limits, strict inputs and OAuth JSON exchange/expiry mapping.
They do not establish a deployed instance's API enablement, content permissions, database OAuth connection, warehouse cost, CORS policy or successful live OAuth consent.
No Looker instance, API key, token, query or Studio asset was accessed during implementation.
