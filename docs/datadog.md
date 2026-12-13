# Datadog

The Datadog package queries metric timeseries, dashboard/monitor metadata, log aggregates and bounded log/event metadata pages.
It uses native Datadog API/application key headers through the existing static credential engine.
It does not create monitors, edit dashboards, ingest data, administer keys, collect live telemetry or install a polling service.

## Keys, site and destination

Start from `datadog-api-keys`, fill in the trusted-site audience and choose the intended ownership before creation.
The template defaults to personal ownership and a concrete US1 base, `https://api.datadoghq.com/api`.
Submit a static credential with this existing input shape:

```ts
{
  kind: "basic",
  username: "the Datadog API key",
  password: "the restricted Datadog application key"
}
```

Here `basic` is the service's two-part credential input shape, not the outgoing HTTP authentication scheme.
The template uses `header-pair` placement to send the API key in `DD-API-KEY` and the application key in `DD-APPLICATION-KEY`.
No Basic or Bearer authorization header is generated for these calls.
Credentials remain in the service's sealed custody and never belong in a binding's public options.
Shared ownership, if selected deliberately, makes the shared credential's upstream access available to the definition's audience.

Use an application key restricted to the permissions needed by the chosen operations, and preserve its intended owner/service-account authority.
The API key, application key, account permissions and product availability must correspond to the same selected Datadog site.
The template's empty `scopes` array does not configure or enforce application-key scopes.
See Datadog's [API/application key guidance](https://docs.datadoghq.com/account_management/api-app-keys/).

Each binding has contract major `1` and a finite `site` option, defaulting to `us1`:

| Site option | Exact API origin |
| --- | --- |
| `us1` | `https://api.datadoghq.com` |
| `us3` | `https://api.us3.datadoghq.com` |
| `us5` | `https://api.us5.datadoghq.com` |
| `eu` | `https://api.datadoghq.eu` |
| `ap1` | `https://api.ap1.datadoghq.com` |
| `ap2` | `https://api.ap2.datadoghq.com` |
| `uk1` | `https://api.uk1.datadoghq.com` |
| `us1-fed` | `https://api.ddog-gov.com` |
| `us2-fed` | `https://api.us2.ddog-gov.com` |

To use another documented site, change the definition to that exact origin plus `/api`, complete the resulting redefinition/reconnection and select the matching binding option.
A site option cannot widen the saved destination policy, so the unmodified US1 template rejects another site's host.
Business inputs accept no URL, host or arbitrary headers.
Endpoint documentation lists these site URLs; it does not establish every product's entitlement or availability for a particular account, including government sites.
See [Datadog sites](https://docs.datadoghq.com/getting_started/site/).

## Named workflows

The deployed package exports `datadogProvider` with six operations:

| Operation | Request and inputs | Required permission |
| --- | --- | --- |
| `datadog.metrics.query` | `POST /api/v2/query/timeseries`; explicit `from`/`to` epoch milliseconds, metric `query`, optional millisecond `interval`. | `timeseries_query` |
| `datadog.dashboards.list` | `GET /api/v1/dashboard`; numeric `start` and `count`, default 25. | `dashboards_read` |
| `datadog.monitors.search` | `GET /api/v1/monitor/search`; optional search `query`, numeric `page`/`per_page` and a supported field/direction `sort`. | `monitors_read` |
| `datadog.logs.search` | `POST /api/v2/logs/events/search`; explicit time range and `query`, optional index names, sort, `limit` and opaque `cursor`. | `logs_read_data` |
| `datadog.logs.aggregate` | `POST /api/v2/logs/analytics/aggregate`; explicit range and `query`, optional indexes, required computes and optional bounded group facets/cursor. | `logs_read_data` |
| `datadog.events.search` | `GET /api/v2/events`; explicit range and event `query`, sort, limit and opaque cursor. | `events_read` |

All range inputs use integer Unix epoch milliseconds and require `from < to`.
The helper does not convert them to Unix seconds accidentally or choose an implicit time window.
Logs/event range fields are serialized using the provider's documented request parameter/body structure.
Native query-language validation and data access remain Datadog's responsibility.
Sources: [timeseries query](https://docs.datadoghq.com/api/latest/metrics/query-timeseries-data-across-multiple-products/), [dashboard listing](https://docs.datadoghq.com/api/latest/dashboards/get-all-dashboards/), [monitor search](https://docs.datadoghq.com/api/latest/monitors/monitors-search/), [logs search](https://docs.datadoghq.com/api/latest/logs/search-logs-post/), [log aggregation](https://docs.datadoghq.com/api/latest/logs/aggregate-events/) and [event listing](https://docs.datadoghq.com/api/latest/events/get-a-list-of-events/).

```ts
const result = await service.capability("my-datadog", "datadog.metrics.query", {
  from: 1760000000000,
  to: 1760000300000,
  query: "avg:system.cpu.user{*}",
});
if (result.outcome === "success") {
  // result.result.data.attributes contains series, times and values.
}
```

The definition and time range above are illustrative; choose an intended query and configured connection.
Each call makes one upstream request and never retries or drains pages automatically.

## Reporting shape and data limits

Metrics use Datadog's recommended v2 timeseries endpoint with one `metrics` query named `a` and formula `a`.
The result retains series group tags/query indices/units, millisecond `times` and aligned numeric/null `values` arrays.
It validates that each series has a matching value array and every value array matches the time axis.
A null point remains a null measurement; it is not converted to zero.
A missing secondary unit remains null in its array position.
Datadog may choose a larger interval than requested to fit its point limits, so use returned timestamps rather than constructing a time axis from the requested interval.
Other data sources or multi-query formula requests remain available through native routing.

Dashboard output includes identity, title, layout, timestamps, URL and read-only status when returned.
It omits widgets, description text, author details and full dashboard configuration.
Monitor output contains identity, name, status/type, tags and last-triggered time, plus returned numeric pagination metadata.
It excludes monitor query strings, messages, options, creators and notification configuration.
The package provides no full-monitor or full-dashboard configuration helper.

Log search returns IDs and selected timestamp/host/service/status/tag fields only.
It omits raw log messages and arbitrary custom attributes.
Event search returns IDs, timestamps, tags and host/service/status fields from the event envelope.
It also retains selected nested title/service/hostname/status/source/monitor identity metadata at its native paths, while omitting raw messages, arbitrary attributes and nested monitor configurations.
Selected metadata and group facet values can still contain user-provided or sensitive information; projection is not a guarantee about the content of those strings.
Returned links are not followed or exposed as pagination destinations.

Log aggregation supports 1-5 count/cardinality/percentile/sum/min/max/average/median computations.
A non-count aggregation requires an explicit metric.
It supports total or timeseries results and optional interval strings, with at most two group facets and a local range of 1-100 values per facet.
Results retain native bucket `by` and `computes` values, including aggregate timeseries points.
A set of returned buckets is not proof that every possible facet combination was returned.

Each response is bounded by the shared 8 MiB named JSON-response limit.
Page counts/limits are locally capped at 100 for dashboard, monitor, log and event pages; defaults are 25.
Native routing remains available when a broader supported data contract is needed.

## Pagination and partial results

The named wrapper contains `outcome`, `httpStatus`, a typed `result` when verified, safe `meta` and `warnings`.
The outcome is `success`, `partial` or `failed`; HTTP 200 alone is not a completeness guarantee.
Nonfatal warning entries, query errors or an incomplete execution status such as `timeout` mark verified data as `partial`.
A response that fails its result shape is `failed` rather than a fabricated empty report.
Warning codes are retained when safely shaped, while warning titles/details and free-form query-error text are replaced with generic messages.

For log/event search and aggregation, pass returned `meta.page.after` unchanged into the next call's `cursor`.
The helper preserves the opaque token but never parses or follows a returned next-page URL.
Dashboard pages use `start`/`count`; monitor search uses `page`/`per_page` and returned metadata.
These pagination models are separate and must not be treated as one numeric cursor scheme.
No result wrapper claims a complete organization export or a transactional snapshot across pages.
Datadog specifically documents that warning-bearing log/event results may be partial.

HTTP 429 raises `datadog-rate-limited` and retains a valid `Retry-After` delay without waiting or replaying.
Other unsuccessful HTTP statuses, malformed JSON and over-limit bodies fail through safe service errors.
Provider error text is not copied into those messages, and redirects are not followed.
Request quotas and query/resource limits vary by endpoint/account; the package adds no throughput promise or scheduler.
See [Datadog rate limits](https://docs.datadoghq.com/api/latest/rate-limits/).

## Native access and verification

Use the same definition with `service.fetch` for other supported Datadog APIs under the saved exact `/api` base.
The service places both keys; the Data App never forwards them itself.
Native responses preserve provider status, headers and body and do not apply named metadata projections or the partial-result wrapper.
Do not mistake a returned Datadog application URL for an API destination or widen a definition to an arbitrary URL.
This package does not implement OAuth, key administration or telemetry ingestion.

`node --test test/datadog.test.ts` exercises synthetic registry/template/wire tests.
They verify both key headers, the finite site map and saved-host enforcement, all six endpoints, millisecond ranges, timeseries alignment/nulls, metadata projection, opaque cursors, partial warnings/errors/status and safe HTTP/rate failures without retries.
Typecheck and targeted Biome checks passed for the addition.
Official documentation establishes the API contracts; no live keys, real logs/metrics, monitor/dashboard configuration, private account data or paid queries were used.
Product entitlements, restricted-key scope enforcement and live API acceptance remain untested.
