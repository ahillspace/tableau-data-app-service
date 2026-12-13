# Sentry reporting

The `sentry` package supplies projected project, team, issue and release metadata plus organization ingestion statistics.
It uses the public v0 REST API and performs one request per operation.
No named workflow mutates an issue or retrieves a full event, attachment, replay, stack trace or user profile.

## Connection and access

Use `sentry-auth-token` with a static Bearer user authentication token or an internal-integration token carrying the required read permissions.
A DSN ingestion key is not a substitute for a reporting token.
The static route does not acquire or refresh OAuth tokens; replace or reconnect credentials when they expire or are revoked.
Refer to the [authentication guide](https://docs.sentry.io/api/auth/) and [token creation tutorial](https://docs.sentry.io/api/guides/create-auth-token/) for token setup and authority.
Request only the scopes required by the selected endpoints; permissions and organization/project membership remain authoritative.

The shipped connection binds `https://us.sentry.io/api/0`.
Operation options require `organization`, a fixed organization slug or ID, and default `region` to `us`.
For example, configure `{ "organization": "example-org", "region": "us" }` for a US organization.
For DE organizations, explicitly save only `https://de.sentry.io/api/0` and select `de`.
The `global` option requires an explicitly saved `https://sentry.io/api/0` definition.
Region selection cannot expand the saved destination boundary.
The [API overview](https://docs.sentry.io/api/) documents global and US/DE regional endpoints and notes that resource support varies by region.
Choose the organization's correct region directly; neither the helper nor a pagination link may change the origin.
The package does not accept arbitrary self-hosted origins; an operator can use a separately defined native integration for a trusted self-hosted service.
The fixed operation organization constrains named workflows; native requests retain the broader authority of the saved base and token.

## Reporting contracts

| Operation | Route under `/api/0/organizations/{organization}/` | Least read scope |
| --- | --- | --- |
| `sentry.projects.list` | `projects/` | `org:read` |
| `sentry.teams.list` | `teams/` | `org:read` |
| `sentry.issues.list` | `issues/` | `event:read` |
| `sentry.releases.list` | `releases/` | `project:read` |
| `sentry.events.counts` | `stats_v2/` | `org:read` |

The [official Sentry OpenAPI](https://github.com/getsentry/sentry-api-schema/blob/main/openapi-derefed.json) provides the source routes, parameter types, scope alternatives and response fields.
The least read scopes above are chosen from the documented alternatives; broader write/admin scopes are not required by these reporting helpers.

List operations return one page with `httpStatus`, projected `result`, `nextCursor` and nullable `hasMore`.
Projects, teams and releases accept `per_page` from 1 to 100 (default 25); issues use `limit` with the same local bounds.
An opaque `cursor` continues the page without interpretation.
The [pagination guide](https://docs.sentry.io/api/pagination/) defines Link headers and the `results` indicator.
The helper returns a cursor only when the next link says `results="true"` and its origin and exact route match the configured request.
It never requests that URL, forwards credentials to it, or changes the organization from its contents.
Missing next-link evidence yields `hasMore: null`, rather than claiming exhaustion from a short page.
A next link with `results="false"` yields `hasMore: false` and a null cursor even if Sentry supplies a polling cursor.

Project output contains IDs, slugs, names, optional platform/creation date and membership indication, excluding options and configuration.
Team output contains IDs, slugs, names and optional member counts, excluding member identities and integration mappings.
Release output contains version, dates, new-group counts and compact projects, excluding authors and commit details.
Issue output contains stable issue IDs, short ID, title, level, status, string event count, user count, first/last seen, optional compact project and trend series.
Issue titles can contain application-generated text and remain sensitive.
Counts remain strings where Sentry specifies strings; the helper does not silently coerce large counts into lossy numbers.

Issues default to `statsPeriod: "14d"`, `query: "is:unresolved"` and `sort: "date"`.
For a broader report pass an explicit empty `query`, as documented by [organization issue listing](https://docs.sentry.io/api/events/list-an-organizations-issues/).
Optional project and environment arrays use repeated native keys; sort values and group-stat periods use documented enums.
For example, `{ "query": "", "project": ["123"], "statsPeriod": "7d", "limit": 25 }` returns one page across all issue statuses for that project and period.
The helper supports relative windows up to 90 days as a local query bound; retention and plan limits can be stricter.
It does not infer a snapshot or guarantee that multiple issue pages remain consistent while events arrive.

## Ingestion statistics and wider native reporting

`sentry.events.counts` preserves native `start`, `end`, `intervals` and grouped totals/series from `stats_v2/`.
Choose `groupBy` from outcome, category, reason and project; select `sum(quantity)` or `sum(times_seen)`.
Category-free reports are rejected before sending.
Include `category` in `groupBy` or supply a category filter.
For example, `{ "groupBy": ["category", "outcome"], "statsPeriod": "7d" }` reads seven days of counts grouped by category and outcome.
Optional project IDs, category, outcome and reason filter the report.
Relative `statsPeriod` defaults to 14 days.
Interval defaults to one hour and also supports one day.
Weekly intervals are rejected.
The [event counts reference](https://docs.sentry.io/api/organizations/retrieve-event-counts-for-an-organization-v2/) explains that attachment quantity represents bytes, while times-seen represents attachment count.
It also warns that project grouping can omit rows when many projects/intervals exist and does not support interval series for project grouping.
Filter projects individually when that limit matters; a successful response does not prove complete project-group coverage.
This is ingestion outcome reporting, not a count of unique issues, active users, retained error events or application traffic.
No missing series is fabricated and no counts are recomputed from issue pages.

Native REST access supports additional documented reports within the saved origin, including Explore/Discover query endpoints with their own dataset, field, metadata, partial-scan and retention semantics.
These endpoints are not named helpers here and raw-event export is not claimed.
Native reads require explicit endpoint schemas and may expose sensitive payloads that the named projections omit.

## Failures and verification

The shared reader bounds each JSON response at 8 MiB.
HTTP 429 returns `sentry-rate-limited` with a valid Retry-After hint; other non-success HTTP responses fail safely and retain upstream status metadata.
Unexpected successful envelopes or invalid next-page links return `sentry-invalid-response`.
No provider error body or untrusted link URL is copied into public errors, and no request is retried automatically.
The [rate-limit guide](https://docs.sentry.io/api/ratelimits/) describes the endpoint concurrency/rate headers; coordinate callers instead of assuming a fresh budget per Data App.
A configured template establishes transport authority, not live token validity, project visibility or product entitlement.

`test/sentry.test.ts` resolves all five operations through the real registry and validated template using synthetic upstream responses.
Coverage checks regional wire routes, trailing slashes, safe projections, exact string counts, native interval preservation, repeated filters, explicit empty issue query, opaque Link cursor extraction, untrusted-link rejection, invalid inputs, safe 403/429/malformed failures, no replay and Bearer placement.
The local API test checks category selection and hourly/daily event-count intervals, including rejection before provider dispatch.
The [local test prerequisites](running.md#test), including Postgres and Redis, must be installed.
Run the following local checks.

```sh
npm run build
node --test --test-global-setup=test/support/global.ts --test-concurrency=1 test/sentry.test.ts
npm run typecheck
```

The global setup starts private local Postgres and Redis processes for the synthetic API fixture.
No live Sentry account, secrets, writes or runtime entitlement checks were used.
