# Mixpanel analytics

The Mixpanel package reads calculated JSON reports and bounded event/property summaries through the current documented Query API.
It uses service-account HTTP Basic authentication and explicit project/data-view binding options.
It does not ingest events, export raw event streams, query full user profiles or administer service accounts.

## Connect a service account and residency

Use `mixpanel-service-account`, set the intended trusted-site audience and submit a static `basic` credential with the service-account username and secret.
The template defaults to personal ownership; select shared ownership deliberately before creation if the audience should use an operator-owned service account.
An account's project membership, reporting role, data-view access and classified-data sensitivity settings determine what Mixpanel returns.
The template's empty `scopes` array does not configure those upstream permissions.
The deprecated project-secret method and public ingestion project token are not interchangeable with this service-account setup.
See [service accounts](https://docs.mixpanel.com/reference/service-accounts) and [Query API authentication](https://docs.mixpanel.com/reference/query-api-authentication).

The saved template allows one concrete US Query API base, `https://mixpanel.com/api/query`.
Current official endpoint specifications list these residency bases:

| Binding `region` | Exact Query API base |
| --- | --- |
| `us` | `https://mixpanel.com/api/query` |
| `eu` | `https://eu.mixpanel.com/api/query` |
| `in` | `https://in.mixpanel.com/api/query` |

Choose the region that matches the project's actual data residency.
For an EU/India project, replace the saved definition's exact base, complete redefinition/reconnection and use the matching region option.
The helper never constructs an arbitrary hostname or forwards a credential to a URL returned inside a report.
A different region option cannot widen the saved destination policy.
The package follows `/api/query` from the current documentation rather than assuming older `/api/2.0` aliases are its current Query API contract.
See the server definitions in [saved Insights queries](https://docs.mixpanel.com/reference/insights-query).

Each named operation uses contract major `1` and binding options:

```json
{
  "region": "us",
  "projectId": 12345,
  "workspaceId": 67890
}
```

`projectId` is required; `workspaceId` is the optional Mixpanel data-view workspace identifier, not a service Storage workspace ID.
Mixpanel instructs projects with Data Views to include the global data view's workspace ID.
The helper adds `project_id` and `workspace_id` consistently, and business inputs cannot override the project, residency or host.
These options constrain named calls, while native project access remains subject to the service account's actual membership and the saved API base.
The Basic credential is placed by the service and never appears in query parameters or binding options.

## Calculated reporting workflows

The deployed package exports `mixpanelProvider` with six operations:

| Operation | Request and input | Result |
| --- | --- | --- |
| `mixpanel.insights.query` | `GET /insights`; required saved report `bookmark_id`. | Native `computed_at`, `date_range`, `headers`, dynamic `series` and additional JSON metadata. |
| `mixpanel.retention.query` | `GET /retention`; explicit calendar dates, optional born/return events and expressions, retention method, interval/count/unit and unbounded counting choice. | Cohort-date keys with native `counts` and `first` values. |
| `mixpanel.events.counts` | `GET /events`; explicit dates and event-name array, analysis type and day/week/month unit. | Native date `series`, sparse per-event values and legend metadata. |
| `mixpanel.events.names` | `GET /events/names`; analysis type and limit. | The provider's bounded current-month top event-name list. |
| `mixpanel.properties.top` | `GET /events/properties/top`; one event name and limit. | Property names with their native counts. |
| `mixpanel.properties.values` | `GET /events/properties/values`; one event, property `name` and limit. | A bounded string list of top values for that event property. |

The wrapper retains `httpStatus`, bound `projectId`/`region`, verified native `result` and the explicit requested calendar range when applicable.
Saved Insights uses the report's saved configuration and returned `date_range`; the helper does not invent unsupported date overrides or reuse an arbitrary funnel ID as an Insights bookmark.
Create and save the intended Insights report in Mixpanel before querying its bookmark ID.
The report's headers describe the nesting of dynamic breakdown keys, so retain them with the series.
See [saved Insights](https://docs.mixpanel.com/reference/insights-query), [retention](https://docs.mixpanel.com/reference/retention-query) and [aggregate event counts](https://docs.mixpanel.com/reference/list-recent-events).

```ts
const report = await service.capability("my-mixpanel", "mixpanel.events.counts", {
  events: ["Signup", "Purchase"],
  from_date: "2026-01-01",
  to_date: "2026-01-07",
  type: "general",
  unit: "day",
});
```

Use the actual definition, event names and intended reporting interval.
Dates are calendar strings, not Unix timestamps, and must satisfy `from_date <= to_date`.
No UTC normalization, missing-date zero filling or flattening of report breakdowns is performed.
Event arrays are JSON-encoded as the single native `event` query parameter.
`general`, `unique` and `average` remain distinct provider analysis types.
The named event-count helper exposes day/week/month units; other native granularity choices require their own provider-contract check.

Retention defaults to first-time (`birth`) retention, one-day intervals and bounded counting.
`compounded` is the documented recurring-retention method; `unbounded_retention=true` accumulates retention from later intervals.
The helper supports up to 100 intervals locally, with the documented 90-day maximum for a daily interval.
It preserves the 0th interval and native `first` values, without converting them into a percentage or forcing monotonically decreasing counts.
Retention is not a funnel, and a later interval can exceed the preceding one.
Segmentation by property through the retention `on` parameter is outside this basic retention helper's shape.

Top event/property lists have explicit limits rather than pagination cursors.
Event names and property values default to 100 and are locally limited to 255; top-property counts default to 10 and are locally limited to 100.
A top list is not a complete event dictionary, full property-value domain or historical schema inventory.
Aggregated breakdowns and property values can still reveal sensitive user attributes.
See [event names](https://docs.mixpanel.com/reference/query-months-top-event-names), [top properties](https://docs.mixpanel.com/reference/query-events-top-properties) and [property values](https://docs.mixpanel.com/reference/query-events-top-property-values).

## Current, maintenance and newer interfaces

Mixpanel now explicitly marks its legacy Funnels and Segmentation Query APIs as maintenance mode and recommends discontinuing new use of those interfaces.
This package supplies no new named wrappers for them.
Their documented native paths under the Query API base are `GET /funnels/list`, `GET /funnels` and `GET /segmentation`.
Native routing can still reach a documented endpoint when explicitly chosen and authorized; maintenance status is distinct from a service routing block.
See [saved funnels](https://docs.mixpanel.com/reference/funnels-list-saved), [funnel queries](https://docs.mixpanel.com/reference/funnels-query) and [segmentation queries](https://docs.mixpanel.com/reference/segmentation-query).

The current [Custom Insights Query](https://docs.mixpanel.com/reference/insights-run-query) is a separately documented beta POST interface at `/api/query/insights/query` for request-body-defined analytics.
Its schema can change before general availability, so it is not presented here as a stable named replacement for every legacy report.
The stable saved-Insights helper and current native access remain available without inventing beta availability or parameter equivalence.
No JQL/script execution, profile/activity feed or credential-administration helper is included.

## Raw Export and ingestion are separate APIs

The Raw Event Export API returns newline-delimited JSON event records, not the calculated Query API JSON envelope.
Its documented hosts are `data.mixpanel.com`, `data-eu.mixpanel.com` and `data-in.mixpanel.com`, using `/api/2.0/export` for the corresponding residency.
They are intentionally absent from this Query API template.
An explicitly requested export needs a separate exact-host definition and a streaming NDJSON consumer; calling `response.json()` on the entire multi-record stream is not the correct contract.
The named report reader neither follows an export URL nor loads raw user event/profile data as a fallback.
See [raw event export](https://docs.mixpanel.com/reference/raw-event-export).
Ingestion APIs use their own destinations, authentication and request semantics and are not implemented by this package.

## Limits, errors and completeness

Each named call makes one read request and returns one bounded JSON report, capped by the shared 8 MiB named-response limit.
It does not split time ranges, drain cursors, cache results or retry requests automatically.
HTTP 429 raises `mixpanel-rate-limited` and retains a valid `Retry-After` hint when provided.
Other unsuccessful HTTP statuses produce safe service errors, and HTTP-200 provider refusals fail explicitly as `mixpanel-query-error`.
Malformed report envelopes and NDJSON passed to a JSON-report reader fail rather than appearing as empty successful analytics.
Provider free-form error text is not echoed, and redirects are not followed.

Mixpanel documents Query API budgets of 60 queries/hour and 5 concurrent queries per project, with different limits for Raw Export and ingestion.
The package does not provide a rate scheduler or assume an absent retry header means immediate retry is safe.
See [API rate limits](https://docs.mixpanel.com/reference/rate-limits).
Service-account sensitivity/data-view filtering and a saved report's own settings remain part of the result's meaning.
A verified report shape does not establish an unrestricted project census or data freshness beyond the provider's returned metadata.

## Verification

`node --test test/mixpanel.test.ts` passes 16 synthetic registry/template/wire tests.
They verify all six current routes, service-account Basic placement, bound project/data-view IDs, finite residency hosts, actual calendar ranges, event-array encoding, limit/interval rules, preservation of report series/metadata, safe errors/rate hints and absence of retries.
Typecheck and targeted Biome checks passed for the addition.
Actual generated query parameter sets were additionally validated against the current official embedded OpenAPI schemas with a temporary JSON Schema validator outside the repository, and all six official response examples passed the local result readers.
No live service account, private event/profile data, ingestion, export or paid analytics query was used.
Live project permissions, classified-data filtering, report availability and endpoint acceptance remain untested.
