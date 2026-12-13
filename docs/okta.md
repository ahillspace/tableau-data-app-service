# Okta identity governance reporting

`oktaProvider` from `src/extensions/okta/operations.ts` exposes six opt-in read operations: `okta.system-log.list`, `okta.sign-ins.list`, `okta.users.list`, `okta.groups.list`, `okta.groups.members`, and `okta.users.groups`.
The `okta` catalog template uses a shared service application and bearer placement.
No named operation changes users, memberships, factors, policies, sessions, credentials or recovery settings.

## Setup and organisation boundary

Follow [Okta's OAuth service application guide](https://developer.okta.com/docs/guides/implement-oauth-for-okta-serviceapp/main/).
Register the public JWK in the service application, seal the matching `signingPrivateKey` using TDAS's normal credential setup, and set the client ID, JWT issuer/subject and registered key ID in the definition.
Use the org authorization server's `https://YOUR_ORG.okta.com/oauth2/v1/token`, not a custom authorization server such as `/oauth2/default/v1/token`.
The template uses supported `private_key_jwt` authentication with RS256 and a five-minute assertion lifetime.
Access tokens are acquired using client credentials and `expires_in`; there is no refresh-token grant.
Explicitly grant `okta.logs.read`, `okta.users.read` and/or `okta.groups.read` for the installed operations and assign the service app the required least-privilege administrative role/resource set.
Scopes alone do not grant administrative access.
Do not enable automatic Super Administrator assignment to make missing access disappear.

Replace the example org origin consistently in the token endpoint, assertion audience, `apiHosts` and operation options `{ "orgOrigin": "https://YOUR_ORG.okta.com" }`.
The fixed host is that origin plus `/api/v1`.
Operation options belong to the operator's sealed definition, never viewer input.
The exact definition host allowlist remains enforced by the outbound router.
The package accepts standard single-label `okta.com`, `okta-emea.com` and `oktapreview.com` organisation origins; custom domains and other regional/government suffixes are outside this initial contract.
No token, client assertion or org selection is accepted from a Data App caller.

## Paging, counts and event semantics

Directory pages use an opaque `after` cursor with `limit` from 1 to 200.
Copy `pagination.nextAfter` into the same operation with the original inputs and definition.
Only same-origin, same-path Link continuations with unchanged echoed query parameters are accepted; provider URLs are never followed as arbitrary transport destinations.
An absent next cursor means that bounded query has finished.
[`users.groups`](https://developer.okta.com/docs/api/openapi/okta-management/management/tags/userresources/other/listusergroups) also accepts `after` and an optional `limit` from 1 to 200.
Omitting its limit preserves Okta's default page size of 200.
Follow its `pagination.nextAfter` until absent to retrieve all memberships.
The current endpoint reference documents these parameters even though the pinned management OpenAPI below omits them.
The shared JSON reader bounds all response bodies to 8 MiB.

[Listing users](https://developer.okta.com/docs/api/openapi/okta-management/management/tags/user/) excludes deprovisioned users by default.
Use the explicit `status` filter and exhaust each relevant status when computing population counts; concurrent directory changes mean this is not a transactional snapshot.
There is no invented universal user-count endpoint or total derived from one page.
[Groups](https://developer.okta.com/docs/api/openapi/okta-management/management/tags/group/) request `expand=stats` and retain provider-supplied `usersCount` and `appsCount` when present.
Summing group membership counts does not produce a distinct organisation user count.
Profiles expose only selected business name/department/title fields, and omit login/email, credentials, arbitrary custom profile fields and credential/recovery links.

[System Log queries](https://developer.okta.com/docs/reference/system-log-query/) require explicit ordered `since` and `until` timestamps, ascending order and at most 1,000 events per page.
The initial request sends both date bounds.
Continuation requests send the validated `after` cursor in place of `since`, retaining `until`, limit, ordering and the sign-in filter.
Keep both original date bounds in the operation input when continuing.
The package deliberately uses bounded queries instead of unbounded polling, whose next link can remain present on empty pages.
An empty page with a next cursor is not completion.
Logs older than 90 days are unavailable, and late-arriving events mean results are not an immutable snapshot.
`sign-ins.list` selects `user.session.start` and `user.authentication.sso` events.
It normalizes SUCCESS to `success`, FAILURE to `failure`, DENY to `blocked`, and other outcomes to `other`, while retaining the provider's original outcome result.
An authentication attempt and an SSO event can describe related activity; do not equate event counts with distinct sessions or users.
Log projection retains event identity, timestamp, type, severity, actor/target IDs and outcome result.
It omits debug data, authentication context, session identifiers, addresses, IPs, user agents and free-form failure reasons.

## Failures and verification

HTTP 429 destroys the body immediately and surfaces `okta-rate-limited`, with a safe integer Retry-After or wait derived from `X-Rate-Limit-Reset` when available.
There is no business replay or automatic paging.
HTTP permission failures remain failures with upstream status; unexpected arrays/envelopes and untrusted continuation links fail closed.

The official [management OpenAPI](https://github.com/okta/okta-management-openapi-spec/tree/ec20a8e9f2f204912d9b0f03a866ea5d181e69d5/dist/current) version 2026.44.0 and the linked service-app/System Log guides establish the routes, scopes and parameters.
`node --test test/okta.test.ts` checks template/discovery, request construction, projection, bounded logs, sign-in outcomes, cursor safety and throttling with synthetic responses.
No live tenant was accessed.
