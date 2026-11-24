# PagerDuty operational reporting

The `pagerduty` package reads incident, service, team, log metadata and aggregate incident analytics.
No named workflow creates, acknowledges, resolves or changes an incident.

## Setup and regional authority

Use `pagerduty-api-token` with a static token input containing only the raw REST API key.
The template's supported header placement adds `Token token=` to form PagerDuty's Authorization value.
Prefer a read-only account token or a least-authority user/scoped token.
An Events API integration/routing key is not a REST API credential.
Alternatively use `pagerduty-oauth-token` with an already acquired scoped OAuth access token; the template sends `Bearer` and does not automate acquisition or refresh.
These templates use the existing static header/Bearer engine and require no new authentication protocol.
The [authentication guide](https://docs.pagerduty.com/developer/authentication) and [API access key guide](https://docs.pagerduty.com/account-admin/api-access-keys) describe token authority and restrictions.

Both templates bind the US REST origin `https://api.pagerduty.com`.
For EU, explicitly save only `https://api.eu.pagerduty.com` and set operation options to `{ "region": "eu" }`.
The default options select `us`; a region option cannot expand a saved definition's destinations.
Use the correct host directly instead of depending on cross-region forwarding.
The [regional guide](https://docs.pagerduty.com/get-started/service-regions) and [network requirements](https://docs.pagerduty.com/account-admin/safelist-ips) identify the REST destinations.
No Events API, status page, web UI or arbitrary destination is added to either template.

## Workflows

| Operation | REST route | Scope for scoped OAuth |
| --- | --- | --- |
| `pagerduty.services.list` | `GET /services` | `services.read` |
| `pagerduty.teams.list` | `GET /teams` | `teams.read` |
| `pagerduty.incidents.list` | `GET /incidents` | `incidents.read` |
| `pagerduty.incidents.logs.list` | `GET /incidents/{incidentId}/log_entries` | `incidents.read` |
| `pagerduty.analytics.incidents` | `POST /analytics/metrics/incidents/all` | `analytics.write` |

The analytics POST is a reporting query, despite its documented scope name.
Use only scopes needed by the selected operations; listing scopes here does not grant them.
The [official OpenAPI](https://github.com/PagerDuty/api-schema/blob/main/reference/REST/openapiv3.json) is the route, filter, scope and response-shape source for these contracts.
The [incident listing reference](https://docs.pagerduty.com/developer/api/reference/rest/incidents/list-incidents) and [aggregate analytics reference](https://docs.pagerduty.com/developer/api/reference/rest/analytics/get-analytics-metrics-incidents-all) provide executable endpoint examples.

All list operations accept `limit` from 1 to 100 (default 25), `offset` (default 0) and `total` (default false), and return one bounded page.
Responses retain `limit`, `offset`, `more` and optional nullable `total` in `result` alongside the projected collection.
`nextOffset` is present only when `more` is true and another same-sized page fits the documented 10,000 offset-plus-limit ceiling.
`paginationBlocked` distinguishes a ceiling from exhaustion; narrow filters/time ranges instead of treating blocked continuation as complete.
The [pagination guide](https://docs.pagerduty.com/developer/pagination) documents the ceiling and separately describes cursor-based endpoints.
These selected list endpoints use offsets; no cursor is invented and no pages are fetched automatically.
Offset reporting over changing incidents can duplicate or miss records, so deduplicate by stable incident ID where necessary.

Services support `query`, `team_ids` and selected `include` values (`teams`, `escalation_policies`).
Teams support `query`.
Incidents require explicit `since`/`until` timestamps; the helper conservatively bounds the range to 180 days within the documented six-month maximum.
Filter by `service_ids`, `team_ids`, `statuses`, `urgencies` and selected sort orders.
Optional `include` accepts `teams`, `priorities` or `services`.
Arrays become repeated bracket query keys, such as `service_ids[]=P1&service_ids[]=P2`.
Incidents expose reporting fields and compact service/team/priority references, excluding full alert/event bodies, responder identities and conference details.
Service output excludes integration keys and configuration.
Log output exposes IDs, types, timestamps and compact incident/team references; it omits free text, channel payloads, event details and agents.
Use native REST for explicitly requested detailed incident investigations under the same destination and credentials.

For aggregate analytics, supply `filters.created_at_start` inclusive and `created_at_end` exclusive, with an ordered range at most 365 days.
A `service_ids` or `team_ids` filter is required by the local contract for every credential, satisfying the documented requirement for user/OAuth tokens.
Choose `aggregate_unit` day, week or month, or omit it to aggregate the whole range; `time_zone` defaults to `Etc/UTC`.
Optional urgency and major-incident filters preserve the provider's semantics.
Native numerical metrics and null denominators remain available; missing metrics are not converted into zero.
Analytics may require account entitlement and processing can lag by roughly 24 hours under normal conditions, according to the endpoint reference.
The helper does not substitute listing-derived metrics when analytics access fails.

## Failures, native access and evidence

Every request includes `Accept: application/vnd.pagerduty+json;version=2`.
Named output contains the upstream `httpStatus` and parsed/projected `result`.
HTTP failures remain explicit errors; 429 is `pagerduty-rate-limited` with a valid Retry-After hint, and no automatic replay occurs.
Unexpected successful envelopes are `pagerduty-invalid-response`; error bodies are not copied into public error text.
The shared JSON reader enforces an 8 MiB response bound.
Native REST access supports broader documented reads within the saved origin but does not receive these projections or typed input validation.
Permissions and product entitlements remain authoritative; a configured template does not establish runtime availability.

`test/pagerduty.test.ts` resolves all five workflows through the real package registry and validated template with synthetic upstream responses.
It verifies API version headers, analytics body, repeated array encoding, metadata projection, continuation ceiling, invalid ranges/IDs, safe HTTP 403/429/malformed failures, single-attempt behavior, exact regional destination restrictions and both credential header formats.
Run `node --test test/pagerduty.test.ts` and `npm run typecheck`.
No live account, credentials, incident writes or entitlement checks were used.
