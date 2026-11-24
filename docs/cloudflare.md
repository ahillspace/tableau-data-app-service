# Cloudflare zone analytics

The `cloudflare` package provides three read operations for zone discovery and fixed-zone hourly HTTP analytics.
It uses a scoped Cloudflare API token, not a Global API Key, browser session or AWS credentials.
No DNS, zone settings, firewall, storage or Workers mutation is installed.
Each invocation makes one upstream request with no automatic retry or hidden fanout.

## Token and zone binding

Seal a Cloudflare API token as the normal token credential; the template sends `Authorization: Bearer TOKEN` only to `https://api.cloudflare.com/client/v4`.
Grant **Zone Read** for discovery and **Analytics Read** for the intended zone resources, keeping the resource scope as narrow as the application requires.
These are upstream token permissions, not OAuth scopes added by the template.
The official [GraphQL authentication guide](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/graphql-client-headers/) recommends token authentication.
The shared preset deliberately uses one token for its configured audience, not each viewer's own Cloudflare identity.
Personal ownership can isolate separately installed tokens.
Static tokens do not refresh; replace revoked/rotated credentials through normal setup.
No token creation or permission grant is performed by the package.

`cloudflare.zones.list` uses empty binding options and returns one page of compact zone metadata.
The other operations fix a 32-character lowercase hexadecimal `options.zoneId` from that discovery.
The current token's actual resource permissions, account membership and plan remain authoritative.
The provider never follows a returned zone/account URL or switches zone after an error.

| Operation | Request |
| --- | --- |
| `cloudflare.zones.list` | GET `/zones?page=...&per_page=...`, local page size 1-50. |
| `cloudflare.zones.get` | GET `/zones/{zoneId}`, verifying the returned identity. |
| `cloudflare.http.hourly` | POST `/graphql`, a fixed `httpRequestsAdaptiveGroups` query. |

Zone responses omit nameserver/configuration blobs and arbitrary fields.
Use upstream `result_info` metadata to advance zone page numbers; it is a list of token-visible zones, not a completeness claim about every account.
See [zone listing](https://developers.cloudflare.com/api/resources/zones/methods/list/).
REST `success: false` is a logical `cloudflare-api-error` even when HTTP status is 200.
HTTP failures, 429, malformed/oversized JSON and invalid identities fail with normalized errors.

## Hourly analytics recipe

Attach `cloudflare.http.hourly` with the intended fixed zone.
Call the existing SDK:

```ts
const hourly = await service.capability("cloudflare", "cloudflare.http.hourly", {
  from: "2026-11-23T00:00:00Z",
  to: "2026-11-24T00:00:00Z",
});
renderTraffic(hourly);
```

The input requires explicit UTC timestamps and a positive interval of at most seven days.
The query uses an inclusive start and exclusive end, hourly grouping/order, a fixed 1,000-group cap and `requestSource: "eyeball"`.
It returns request `count`, data transfer `sum.edgeResponseBytes`, `sum.visits` and `avg.sampleInterval` for each hour.
Visits are not unique visitors, and bytes are an amount of transferred data rather than a bandwidth rate.
Adaptive metrics may be sampled; retain sample interval and avoid presenting them as exact request logs.
The official [migration guide](https://developers.cloudflare.com/analytics/graphql-api/migration-guides/graphql-api-analytics/) identifies adaptive count/bytes/visits, and the [hourly example](https://developers.cloudflare.com/analytics/graphql-api/migration-guides/zone-analytics-colos/) documents hourly dimensions and sampling metadata.
The package does not invoke deprecated REST zone analytics or deprecated by-colo group nodes.

Dataset availability, retention, maximum query time windows and rate limits depend on plan and dataset settings.
The local seven-day bound is not a promise that every plan can serve that interval.
Use [dataset limits](https://developers.cloudflare.com/analytics/graphql-api/limits/) and authorized schema/settings discovery when designing a deployment's reporting window.
There is no fabricated GraphQL pagination cursor: query smaller explicit time windows when needed.
A partial final hour or delayed data is not finalized billing/traffic evidence.
The package does not query raw client IPs, URLs or security event logs.

## GraphQL outcomes

GraphQL permission/plan failures can arrive with HTTP 200, as documented in [error responses](https://developers.cloudflare.com/analytics/graphql-api/errors/).
Output preserves projected data, sampling facts and safe error paths/codes with outcome `success`, `partial`, `error` or `unavailable`.
Free-form upstream error messages and unknown extension fields are omitted.
A null/missing requested zone dataset is `unavailable`, not a successful empty inventory.
A valid zone with an empty series can be a successful zero-row observation.
`partial` must remain visible to the application and cannot silently become complete totals.
Returned data is constrained to the operator-bound zone.
Native `service.fetch` can support separately reviewed account/dataset queries on the same configured host, with their own schemas and permission boundaries.

## Why no AWS provider was added

The existing S3 SDK signing belongs to the service's Files backend and uses service-owned storage configuration.
The provider credential lease and request-placement contract has no SigV4 signer or AWS access-key/session-token custody path.
Reusing Files infrastructure would cross those ownership boundaries, so S3/Athena were left unmodified rather than pretending a Bearer key authenticates AWS queries.
This package is the separately authorized response-based analytics alternative.

## Verification

Four synthetic tests capture all three normal request contracts, sealed Bearer placement, fixed-zone variables, hourly/sampling fields and zone pagination.
They cover HTTP200 logical/GraphQL errors, partial/unavailable outcomes, foreign-zone results and one-request HTTP429 behavior.
No private token, zone, log, live query or chargeable call was used.
These tests establish local wire contracts, not deployed plan availability, metric precision or live account permissions.
