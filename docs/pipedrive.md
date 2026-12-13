# Pipedrive CRM reporting

`pipedriveProvider` in `src/extensions/pipedrive/operations.ts` exposes seven read-only operations using stable API v2:

- `pipedrive.deals.list`, `pipedrive.deals.archived`, `pipedrive.deals.get`.
- `pipedrive.pipelines.list`, `pipedrive.pipelines.get`.
- `pipedrive.stages.list`, `pipedrive.stages.get`.

The [official v2 reference](https://developers.pipedrive.com/docs/api/v1/openapi-v2.yaml) describes these routes, projections and opaque cursor protocol.
Its published API version is `2.0.0`.
Although the documentation URLs contain `/v1/`, these operations send `/api/v2` requests.
They do not use the deprecated v1 pipeline-deals endpoint or mutate CRM records.

## Connection and company boundary

Choose the `pipedrive` API-token template for a private integration or `pipedrive-oauth` for a registered OAuth application.
Both require the operator to replace the example host with `https://YOUR_COMPANY.pipedrive.com/api/v2` and set operation options `{ "companyDomain": "YOUR_COMPANY" }` to the same company subdomain.
Only a single company label is accepted in options; caller input cannot choose a company, URL, credential or authentication header.
The router's exact host allowlist remains the enforcement boundary.
Never widen it to arbitrary Pipedrive companies.

[API tokens](https://pipedrive.readme.io/docs/core-api-concepts-authentication) belong to one user and company and inherit that user's data access rather than granting a separate read-only scope.
Seal the token as the standard static credential; the template places it in the documented `x-api-token` header, never in a query string.
Replacing the user's single active API token breaks other integrations using that token.
Use a suitable restricted integration identity and install only the selected named reads.
Native routing remains as powerful as the credential and is not made read-only by this package.

[OAuth](https://pipedrive.readme.io/docs/marketplace-oauth-authorization) is required for Marketplace applications and provides app-configured permission scopes.
Configure the app with `deals:read` for these views, plus the provider's baseline app permissions, and do not grant `deals:full` or `admin` merely to read pipelines/stages.
Pipedrive's consent screen derives scopes from the app configuration; the template intentionally does not invent a runtime scope request.
Register the TDAS callback URL, set the client ID, and seal the client secret.
The template uses `https://oauth.pipedrive.com/oauth/authorize`, `https://oauth.pipedrive.com/oauth/token`, confidential HTTP Basic client authentication, form bodies and the documented code/refresh grants.
No PKCE extension is claimed by this template.
Access expiry follows `expires_in`; refresh tokens expire after 60 days without use, and refresh extends that window.
Store the provider's latest returned refresh token using the normal TDAS refresh lifecycle.

The OAuth token response includes `api_domain`, but TDAS does not automatically turn token-response data into trusted routing configuration.
The operator must verify the intended company domain and bind that exact origin before enabling the definition.
Do not select the first company implicitly or accept an API domain supplied by a Data App viewer.
The API's existing user visibility and permissions still limit records returned.

## Reporting semantics

List inputs support a page limit from 1 to 500 and an opaque `cursor`.
`nextCursor` is the provider's `additional_data.next_cursor`; null marks the end of that query.
Missing paging metadata and a repeated identical cursor are errors, including on an empty page.
Pass the cursor back only with the same filters, operation and connection.
There is no automatic paging, total inferred from one page, or transactional snapshot guarantee.
Sorting is fixed to ascending ID.
Deal views optionally filter explicit owner, person, organisation, pipeline and stage IDs, documented status arrays, and ordered update-time bounds.
The `updated_since` and `updated_until` bounds require RFC3339 timestamps with seconds and a UTC or numeric offset timezone, without fractional seconds.
Fractional representations, including `.000Z` from `Date.toISOString()`, fail locally before sending.
TDAS does not round or shift a reporting window.
Status arrays are encoded as comma-separated values.
`deals.list` excludes archived deals; use the separate archived operation to report that population.
An update-time query does not by itself provide a complete deletion or audit history.

Deal projections preserve stable entity/relationship IDs, title, status, probability, native monetary value/currency, relevant dates and ARR/MRR/ACV when present.
Pipedrive deal values are native numeric CRM amounts, not Stripe-style minor-unit integers; do not sum different currencies without an explicit conversion policy.
Pipeline/stage projections retain IDs, names, order, probability and rot settings needed to join funnel dashboards.
Arbitrary custom fields, free-form loss reasons, BCC addresses, communication content and response links are excluded.
No users, files, mail or notes endpoints are exposed.

## Limits and verification

[Pipedrive rate limits](https://pipedrive.readme.io/docs/core-api-concepts-rate-limiting) include a company-wide daily token budget and per-token burst limits; endpoint costs and plan allowances vary.
Exhausting a daily budget can block reads until the provider's server-time reset, so do not interpret every 429 as a short burst.
The shared 8 MiB JSON bound applies, valid whole-second Retry-After is retained, and no request is automatically replayed.
HTTP permission failures preserve upstream status without raw provider diagnostics, and `success:false` fails explicitly.

`node --test test/pipedrive.test.ts` checks both templates, seven routes, real filter encoding, cursor handling, projection, provider failures, rate handling and tenant/input boundaries with synthetic responses.
Synthetic credential tests verify `x-api-token` placement, confidential OAuth code/refresh form exchanges, expiry mapping and that returned `api_domain` does not modify the configured allowlist.
No live company, OAuth grant or CRM data was accessed.
