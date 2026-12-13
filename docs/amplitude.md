# Amplitude

The `amplitude` provider supplies bounded Dashboard REST analytics and discoverable cohort metadata.
It performs one request per operation and never queries a live project during tests.

## Connections

Use `amplitude-project` for project analytics.
Enter a static Basic credential with the project's API key as `username` and secret key as `password`.
The shipped US base is `https://amplitude.com/api`.
For an EU project, explicitly save `https://analytics.eu.amplitude.com/api` as the only API base and set operation options to `{ "region": "eu" }`.
The default options are `{ "region": "us" }`.
Bindings require the Dashboard API base for the selected region.
An incompatible binding is unavailable until its definition or region is corrected.
Changing the operation's region cannot expand the saved connection's destinations.
These are project credentials, not the ingestion API key alone, a browser session, or a Developer API PAT.
The authenticated project determines the data boundary; named requests do not accept a project ID override.

Use the separate `amplitude-developer-token` template for native Developer API requests.
Its US base is `https://developer-api.amplitude.com/v1`; explicitly redefine it as `https://developer-api.eu.amplitude.com/v1` for EU.
Supply a static Bearer PAT with only the required scopes.
For example, native `GET /context` checks the token context; `projects:read` covers context and project discovery, while `analytics:read` covers saved-chart discovery and queries.
The documented device authorization flow is not implemented by the finite connection engine; the static PAT path requires no new authentication protocol.
Developer API native list requests use opaque `pagination.next_cursor` with `cursor` and `limit` (default 50, maximum 200), and an underlying 10,000-result search cap.
Its RFC 9457 problem details and optional retry hints are native response data, rather than the Dashboard helper error contract.
No Developer API named workflow is claimed here.

The [official Dashboard REST documentation](https://amplitude.com/docs/apis/analytics/dashboard-rest), [Behavioral Cohorts documentation](https://amplitude.com/docs/apis/analytics/behavioral-cohorts), and [Developer API documentation](https://amplitude.com/docs/apis/developer) establish these distinct credentials, origins, routes and availability.
The Dashboard API uses project time zones; raw event exports use UTC upload hours.
Do not bind ingestion (`api2.amplitude.com` or `api.eu.amplitude.com`), the browser UI (`analytics.amplitude.com`), profile, SCIM or unrelated API hosts into these connections.

## Named workflows

| Operation | Route relative to saved `/api` base | Contract |
| --- | --- | --- |
| `amplitude.users.counts` | `/2/users` | Active or new user counts, native dates, segment metadata and series. |
| `amplitude.events.segmentation` | `/2/events/segmentation` | One full event with optional typed property filters, metric, user type and one property group. |
| `amplitude.retention.query` | `/2/retention` | Starting and returning events, interval, N-day, rolling or N-day-or-before retention. |
| `amplitude.cohorts.list` | `/3/cohorts` | Discoverable cohort ID, name, project ID, size and selected metadata. |

All analytics inputs require valid inclusive `start` and `end` calendar dates in `YYYYMMDD` format.
The local range bound is 365 days, with `i` equal to 1, 7 or 30 for daily, weekly or monthly intervals.
This is a client bound, not a promise that every plan/query supports that duration.
For a practical active-user report, call `amplitude.users.counts` with `{ "start": "20260101", "end": "20260107", "m": "active", "i": 1 }`.
For a signup report, call `amplitude.events.segmentation` with `{ "start": "20260101", "end": "20260107", "e": { "event_type": "Signup" }, "m": "uniques" }`.
Custom events use `ce:name`; custom user properties use `gp:name` where required by the documented property format.
The helper JSON-encodes event objects exactly once using URLSearchParams.

Results contain `httpStatus`, `region` and the typed native `result` envelope.
Analytics metadata remains available alongside the named series fields.
Retention preserves provider labels, `count`, `outof`, `incomplete`, combined values and metadata without filling missing dates or inferring monotonicity.
Retention index zero is the cohort total; subsequent indices represent Day 0 and following intervals.
Null series values remain null.
Cohort results deliberately omit definitions, owners, viewers and sync settings.
Cohort discovery depends on plan/add-on availability and does not imply cohort membership download entitlement.
No operation paginates automatically or invents a cursor where the documented endpoint has none.
The common JSON reader bounds each response at 8 MiB; large cohort lists fail rather than silently truncate.

## Native coverage and limits

Native requests on the project connection can use other documented `/2` Dashboard and `/3` or `/5` cohort routes within the saved base.
Saved chart queries, funnels, bracket retention, real-time/hourly analysis, segmentation formulas and multiple events require their endpoint's native schema.
Cohort membership download is an asynchronous request/status/download sequence with separate quotas and sensitive identifiers; no named download or URL-following helper is supplied.
Do not forward project credentials to a returned download URL without independently establishing its documented trusted destination.
Native capability means transport access within the connection boundary, not validation or normalization by these named contracts.
The templates do not expose ingestion, profile extraction or cohort writes as named workflows.

Dashboard requests share concurrency and cost budgets per project/API key.
The official docs describe five concurrent requests and additional cost limits; coordinate Data Apps using the same project.
HTTP 429 becomes `amplitude-rate-limited`, preserving a valid Retry-After hint through the shared reader.
Other non-success HTTP responses fail safely; malformed or unexpected successful JSON becomes `amplitude-invalid-response`, and an explicit successful-HTTP error envelope becomes `amplitude-query-error`.
No error body is copied into public errors and no request is retried automatically.
Correct invalid parameters, region or credentials before retrying authentication/validation failures.
Repeated reports can change as data or saved chart definitions change; several requests are not a consistent snapshot.

## Verification

`test/amplitude.test.ts` exercises the real registered package against the validated project template with synthetic upstream responses.
Coverage includes all four wire routes, event JSON encoding, retained nulls/metadata, cohort projection, invalid dates/ranges, HTTP 403/429, malformed/query errors, no replay, EU destination isolation and the independent Developer Bearer template.
Run `node --test test/amplitude.test.ts` and `npm run typecheck`.
These tests establish the local contracts and routing, not live credentials, project permissions, query results, plan availability or provider runtime compatibility.
