# Fastly service analytics

The `fastly` package provides five read operations for service identities, historical statistics and recent real-time metrics.
It does not activate service versions, purge caches, create tokens, modify configuration or deploy code.
Each invocation makes one upstream GET with no automatic retry, background polling or hidden service discovery.

## Token and origins

Seal a Fastly API token through the normal token credential setup; the template sends it in `Fastly-Key`.
Prefer a `global:read` token with the minimum available service access and upstream role authority.
The official [token reference](https://www.fastly.com/documentation/reference/api/auth-tokens/user/) describes read-only access and token authentication.
The preset deliberately uses one token for its configured shared audience, not each viewer's Fastly identity.
Personal ownership can isolate separately installed tokens.
Static tokens do not refresh; rotate/revoke them upstream and replace the sealed credential as needed.
The empty OAuth scopes array does not grant more permission than the token has.
No token/user credential creation or browser-session reuse is implemented.

The exact API bases are `https://api.fastly.com` for service/historical reads and `https://rt.fastly.com` for real-time analytics.
These are separate allowlisted origins; a returned URL cannot change either destination.
Remove the real-time base when only historical reporting is needed.
The native router enforces each definition's configured exact host.
All operations except service discovery require fixed `options.serviceId`, obtained from a token-authorized service list.
That binding selects the intended service but does not bypass upstream role/service restrictions.
The provider does not accept an arbitrary host or service ID in browser input.

## Five operations

| Operation | Request |
| --- | --- |
| `fastly.services.list` | GET `/service`, one numeric page of compact identities. |
| `fastly.services.get` | GET `/service/{serviceId}`, compact metadata. |
| `fastly.stats.historical` | GET `/stats/service/{serviceId}`, explicit UTC range/resolution. |
| `fastly.stats.realtime` | GET real-time `/v1/channel/{serviceId}/ts/h/limit/{limit}`. |
| `fastly.stats.realtime-since` | GET real-time `/v1/channel/{serviceId}/ts/{timestamp}`. |

Service output omits publish keys, version configuration, backends, domains and arbitrary private notes.
List input uses `page` and a local `perPage` bound of 1-100, default 50.
A short/empty page ends a simple scan; the provider does not invent a next-link cursor or claim a snapshot inventory.
See the [service reference](https://www.fastly.com/documentation/reference/api/services/service/).

## Historical reporting

Input requires ISO UTC `from` and `to`, with `by` set to minute, hour or day, default hour.
The operation converts timestamps to Unix seconds explicitly instead of relying on the vendor's date-only noon default.
Local maximum windows are 24 hours for minute resolution, 31 days for hourly resolution and 366 days for daily resolution.
Outputs are bounded to 1,500 buckets and retain the upstream response status, selected query metadata and selected numeric cache/traffic metrics with bucket `start_time`.
The local window is a work bound, not a guarantee of account retention or data availability.
Optional geographic region uses the vendor's enumerated names; arbitrary region strings are excluded because the upstream API can silently broaden an invalid region to all regions.
Region filtering is reporting scope, not a security entitlement.
The package does not mix region/datacenter precedence or expose arbitrary field selection.

```ts
const stats = await service.capability("fastly", "fastly.stats.historical", {
  from: "2026-11-23T00:00:00Z",
  to: "2026-11-24T00:00:00Z",
  by: "hour",
});
renderTraffic(stats);
```

Fastly reports completed periods and applies dataset-specific aggregation delays and retention.
The [historical reference](https://www.fastly.com/documentation/reference/api/metrics-stats/historical-stats/) documents minute/hour/day latency, retention and UTC semantics.
A missing recent bucket does not prove that no traffic occurred.
The `bandwidth` field is documented as a total byte quantity across several flows, not an instantaneous bits-per-second measure; keep its upstream meaning when charting it.
Some metric families apply only to VCL or Compute, and unavailable metrics remain absent/null rather than fabricated zeros.
The package omits Next-Gen WAF workspace querying, beta platform metrics and billing invoices.
HTTP200 with non-success historical status is `fastly-api-error`, not a successful empty chart.

## Real-time snapshot and continuation

Real-time analytics has a distinct [origin and response contract](https://www.fastly.com/documentation/reference/api/metrics-stats/realtime/).
`fastly.stats.realtime` returns at most 1-120 recent entries, default 60, from the vendor's last-120-second route.
The result retains `Timestamp`, `AggregateDelay` and ordered `Data` entries with `recorded` and selected `aggregated` measurements.
Per-datacenter maps are excluded from this compact aggregate contract.
These timestamps and delay values remain upstream evidence rather than a claim that the last wall-clock second is fully aggregated.

```ts
const latest = await service.capability<{ Timestamp: number }>(
  "fastly", "fastly.stats.realtime", { limit: 60 },
);
const next = await service.capability("fastly", "fastly.stats.realtime-since", {
  timestamp: latest.Timestamp,
});
renderRecentMetrics(next);
```

Pass the actual returned `Timestamp` for the next explicit call; the timestamp is a scalar path value, never a URL or provider host.
Zero requests the last complete second.
A nonzero continuation must be within the last 120 seconds according to the service clock, so stale clients must reseed with a recent snapshot rather than request an unbounded gap.
The response is also capped locally to 120 entries; a larger/unexpected response fails instead of silently discarding a gap.
Applications own their bounded timer, cancellation, merge/deduplication by `recorded` and recovery after a missed interval.
The package never starts a polling loop or automatically switches from real-time to historical reads.
Native `service.fetch` can support separately reviewed metrics/transport contracts against the same configured origins.

## Failures and verification

HTTP errors, 429, malformed/oversized JSON, wrong service identity and invalid envelopes become normalized provider errors.
There is no fallback to broader service queries, another origin, mutable APIs or weaker authentication.
The shared JSON decoder's 8 MiB limit applies before compact projection, so a small displayed metric set does not make every upstream response small.
No query retries are inferred from a retryable status.

Four synthetic tests capture all five request routes, sealed Fastly-Key placement, historical Unix units, real-time origin/continuation and compact projection.
They cover time bounds, stale cursors, HTTP200 logical failures, malformed responses and one-request HTTP429 behavior.
No token, live service, deployment, purge or billable analytics call was used.
These tests establish local wire behavior, not upstream permissions, retention, metric latency or the completeness of a private service's data.
