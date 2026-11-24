# Klaviyo campaign and event-metric reporting

The `klaviyo` package provides six reads for current omnichannel campaign definitions, message statuses, metric discovery and bounded metric aggregate queries.
It does not send, schedule, cancel or edit campaigns/messages, create profiles or emit events.
Each invocation makes one upstream request with no automatic retry or hidden fanout.

## Private API key and revision

Seal a **private API key** with `campaigns:read` and/or `metrics:read` according to the attached operations.
The template sends `Authorization: Klaviyo-API-Key KEY` only to the exact `https://a.klaviyo.com/api` base.
A public six-character site/company ID is not a server API credential.
Do not put private keys in application code, definition options or URL parameters.
The [authentication guide](https://developers.klaviyo.com/en/docs/authenticate_) distinguishes those credential classes and upstream scopes.
These private-key scopes are set in Klaviyo, not granted by the template's empty OAuth scope array.

The preset defaults to shared ownership for a deliberate audience using that one account/key authority.
Personal ownership can isolate separately installed private keys but does not turn this preset into an OAuth app installation.
Static keys do not refresh; replace revoked/rotated keys through normal setup.
The token's scopes, account authority and actual feature availability remain upstream controls.
No regional hostname is inferred from an account or response; this contract uses the documented API origin.
No URL returned by a campaign, metric or response becomes a new credential destination.

Requests pin stable `revision: 2026-10-15` and JSON:API media type `application/vnd.api+json`.
The primary [OpenAPI](https://github.com/klaviyo/openapi/blob/2026-10-15/openapi/stable.json) and current [campaign overview](https://developers.klaviyo.com/en/reference/campaigns_omni_api_overview) define the contract.
That revision makes the omnichannel campaign API generally available.
Campaign metadata uses `attributes.definition`, while individual message definitions carry their own statuses.
The provider does not mix the old single-channel campaign shape or require the older mandatory channel filter.
Unknown future message status strings remain actual provider evidence rather than being coerced into sent/success.

## Six operations

| Operation | Request and scope |
| --- | --- |
| `klaviyo.campaigns.list` | GET `/campaigns`, `campaigns:read`. |
| `klaviyo.campaigns.get` | GET `/campaigns/{id}`, `campaigns:read`. |
| `klaviyo.campaign-messages.list` | GET `/campaign-messages` filtered by campaign ID, `campaigns:read`. |
| `klaviyo.metrics.list` | GET `/metrics`, `metrics:read`. |
| `klaviyo.metrics.get` | GET `/metrics/{id}`, `metrics:read`. |
| `klaviyo.metrics.aggregate` | POST `/metric-aggregates`, `metrics:read`. |

Campaign/message output retains identity, definition name/archive/status as appropriate and timestamps.
It excludes recipient definitions, profile identifiers, message content, tracking configuration and arbitrary relationships.
Metric output retains ID, name, timestamps and compact integration identity/category.
It does not return raw event payloads, profile email or behavioral histories.
Sparse fieldsets reduce the upstream response and local schemas omit unexpected fields after bounded decoding.
A message `SCHEDULED` or `SENT` status remains a provider state, not proof of delivery to every recipient.

## Provider cursor links

Campaign and message listing accept local `pageSize` 1-100, default 50.
Metric listing follows its documented cursor protocol without inventing an unsupported page-size parameter.
Each list output contains projected `data` and a validated `nextCursor` URL or null from upstream `links.next`.
Pass the exact next cursor with the same operation, fields/filter inputs and page size.
The provider checks the HTTPS origin, exact resource path, original sparse fieldset/filter/size and a single opaque `page[cursor]` query value before returning or using a link.
Foreign/mutated links, duplicate parameters, extra includes and credentials/fragments are rejected.
It reconstructs only the relative query against the fixed configured host and never follows an arbitrary destination.
These are provider-authorized cursors, not a signed TDAS entitlement or a cross-request snapshot.
The current key's account authority applies to every page.

```ts
const campaigns = await service.capability<{
  data: { id: string }[]; nextCursor: string | null;
}>("klaviyo", "klaviyo.campaigns.list", { pageSize: 50 });
if (campaigns.data[0]) {
  const messages = await service.capability("klaviyo", "klaviyo.campaign-messages.list", {
    campaignId: campaigns.data[0].id, pageSize: 50,
  });
  renderMessageStatuses(messages);
}
```

The application chooses whether to fetch another page or another campaign; no implicit all-campaign fanout occurs.

## Event-time aggregate recipe

Discover the intended event metric ID first.
For example, Opened Email, Placed Order and a custom application event are distinct metrics whose measurements have different meanings.
The [aggregate endpoint](https://developers.klaviyo.com/en/reference/query_metric_aggregates) accepts current `metric-aggregate` JSON:API bodies and documents `metrics:read`.
The named input chooses `count`, `unique` and/or `sum_value`, an interval, and at most two permitted grouping dimensions.
The compact grouping allowlist includes `$message`, `$attributed_message`, `$campaign_channel` and `$value_currency` rather than raw email/phone/URL dimensions.
The local explicit UTC time window is positive and at most 31 days; upstream supports larger windows under its own limits.

```ts
const result = await service.capability("klaviyo", "klaviyo.metrics.aggregate", {
  metricId: "YOUR_DISCOVERED_METRIC_ID",
  from: "2026-11-01T00:00:00Z",
  to: "2026-11-24T00:00:00Z",
  measurements: ["count", "unique"],
  interval: "day",
  by: ["$message"],
  pageSize: 100,
});
renderMetricSeries(result);
```

The operation constructs inclusive-start/exclusive-end datetime filters and fixes timezone UTC.
It does not accept arbitrary filter expressions, profile predicates, K-SQL, prompts or model execution.
Results preserve the ephemeral query ID, ordered date array, group dimensions and measurement arrays, checking that requested measurement arrays align with the date axis.
A zero-row result is not fabricated into zero-valued measurements.
Group page size is locally 1-100, default 100; `limitReached` means only that a full group page was returned.
The current response schema documents self links but does not establish a reliable next-cursor field for this POST operation, so the package does not invent an automatic aggregate continuation.
Use smaller explicit windows/group scopes for bounded reports and a separately reviewed native contract for large grouped exports.
A full page is not proof of a complete inventory.

Metric aggregates use **event occurrence time**, which can differ from the send-date attribution windows in Klaviyo's UI campaign/flow reports.
Do not label these results as an exact replacement for UI campaign performance.
The vendor's [aggregate guide](https://developers.klaviyo.com/en/docs/using_the_query_metric_aggregates_endpoint) recommends its separate Reporting API for that use case.
For financial metrics, retain/group currency where applicable and do not add different currencies as one monetary total.
Engagement measurements also depend on metric semantics, bot handling and provider tracking, not just the displayed campaign state.

## Failure and native boundaries

HTTP errors, 429, malformed/oversized JSON, wrong detail IDs and invalid envelopes fail with normalized errors.
A nonempty JSON:API error envelope at HTTP200 is `klaviyo-api-error`, not silent partial success.
No hidden revision fallback, scheduling action or second request occurs.
The shared decoded JSON bound is 8 MiB; page size does not bound the size of every upstream object before projection.
Use native `service.fetch` for separately reviewed reporting endpoints on the same allowlisted API base, with their actual scopes, status semantics and pagination.
No native alternative is permission to send messages or expose private profile data to an unintended audience.

## Verification

Five synthetic tests capture all six request contracts, key/revision headers, current campaign/message shapes, sparse fields, event-time aggregate body and aligned metrics.
They cover provider cursor validation, changed/foreign links, date bounds, identity mismatch, logical errors and one-request HTTP429 behavior.
No private key, tenant campaign, profile, metric query or message send was accessed.
These tests establish local protocol behavior, not deployed scope grants, data freshness, UI attribution equivalence or actual message delivery.
