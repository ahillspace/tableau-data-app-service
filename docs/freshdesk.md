# Freshdesk support reporting

`freshdeskProvider` from `src/extensions/freshdesk/operations.ts` exposes seven read-only API v2 operations:

- `freshdesk.tickets.list`, `freshdesk.tickets.get`.
- `freshdesk.groups.list`, `freshdesk.groups.get`.
- `freshdesk.companies.list`, `freshdesk.companies.get`.
- `freshdesk.ticket-fields.list`.

The current [official Freshdesk API reference](https://developers.freshdesk.com/api/) establishes authentication, resource paths, field types, account permissions, pagination and rate constraints.
These operations do not create tickets, reply, send email, change assignment, alter customer records or modify settings.

## Tenant and credential setup

Choose the `freshdesk` catalog template and replace its API host with the intended `https://YOUR_SUBDOMAIN.freshdesk.com/api/v2`.
Set the operation options to the same fixed helpdesk: `{ "subdomain": "YOUR_SUBDOMAIN" }`.
Only a single DNS label is accepted, and callers cannot supply a host, URL, tenant or authentication field.
The outbound router still enforces the definition's exact host allowlist.
Custom-domain portals and other regional host suffixes are outside this initial template's verified contract.

Freshdesk documents Basic authentication with the agent's API key as the username and `X` as a dummy password.
Seal `{ "kind": "basic", "username": "YOUR_API_KEY", "password": "X" }` through the standard credential setup.
The template sends only the resulting Authorization header to the fixed helpdesk API.
The key is not accepted as operation input, a query value or a viewer-facing result.
API keys inherit the agent's permissions and ticket visibility; they are not independently scoped read-only tokens.
Use an appropriate reporting identity and install only the selected reads.
Native routing remains as powerful as the underlying credential.
An account without access to a resource fails with the provider's HTTP status rather than triggering an automatic permission escalation.

The Freshdesk reference also lists OAuth scopes for these endpoints: `freshdesk.tickets.view_all`, `freshdesk.tickets.view`, `freshdesk.groups.view_all`, `freshdesk.groups.view`, `freshdesk.companies.view_all`, `freshdesk.companies.view` and `freshdesk.ticket_fields.view_all` respectively.
This package supplies the directly documented API-key setup, not an unverified generic OAuth template for the Freshworks application platform.
No public-app refresh lifecycle or tenant discovery is claimed.

## Ticket reporting and dictionary views

`tickets.list` requires an explicit `updated_since` timestamp so the provider's default last-30-days-created filter cannot silently define a dashboard's population.
It sends ascending `updated_at` ordering, and optionally filters by explicit company or requester ID.
No raw search language, email-address filter or viewer-supplied include string is accepted.
The API has no matching `updated_until` parameter in this contract, so this operation is an incremental read rather than a historical snapshot or bounded change stream.
Store a watermark with an overlap and deduplicate by ticket ID/update time when polling, accounting for records changing during pagination.
Default ticket listing excludes spam/deleted tickets; this package does not claim deletion coverage or a complete audit history.

Ticket projections retain stable ticket/requester/responder/group/company/product IDs, subject, numeric status/priority/source, type, timestamps, due dates and escalation/spam flags when present.
Numeric values are preserved for tenant-specific status mappings; use `ticket-fields.list` to read field labels, types and choices rather than assuming fixed labels for every account.
Descriptions, conversation bodies, requester/contact embedding, arbitrary custom fields, email addresses, attachment/download URLs and structured description contents are omitted.
`includeStats: true` explicitly requests `closed_at`, `resolved_at` and `first_responded_at` when available.
The provider charges extra credits for embedding: stats adds two credits to a ticket-list request and one credit to a single-ticket request.
Stats is disabled by default.
Do not interpret absent or null resolution/response timestamps as zero duration.

Group reads use `/admin/groups`, documented for the revamped groups interface launched in March 2021.
They retain group IDs/names/types, agent IDs, calendar ID and dates, and omit assignment/escalation configuration and free-form descriptions.
Older accounts using the previous `/groups` interface are outside this named contract; the implementation does not silently fall back to a different interface.
Company projections retain business identity, tier, health, industry, renewal and creation/update dates, while excluding domains, notes, addresses and arbitrary custom properties.
Field metadata uses the documented `/ticket_fields` route and does not mutate form or ticket definitions.

## Paging, completeness and failures

Freshdesk uses page numbers, not opaque cursor pagination for these listing endpoints.
Pages start at 1, default to 30 records and allow up to 100 records.
The package validates same-origin, same-resource Link continuations and unchanged echoed filters, then returns only `pagination.nextPage`.
Supply that page with the same operation, inputs and connection; no arbitrary response URL is followed.
An empty page can still carry a next link, and no page count is invented from its length.
Tickets stop at Freshdesk's documented 300-page/30,000-ticket cap.
Other paged views use a conservative 500-page bound following the reference's warning against deeper pagination.
At the cap, a next link or full last page sets `pagination.limitReached: true` and returns no executable next page; treat that query as potentially incomplete.
Narrow the incremental range or filters instead of treating this as a complete export.
No `limitReached` claim implies an exact total.
`ticket-fields.list` has no paging input and rejects unexpected paging instead of silently discarding it.

Rate allowances depend on the subscription and endpoint, are shared across the account and include embedding costs.
The response reader bounds JSON to 8 MiB, preserves valid whole-second Retry-After on HTTP 429, and never automatically replays requests.
Permission failures retain upstream status, and malformed responses or hostile/changed Link continuations fail explicitly without returning raw provider diagnostics.

`node --test test/freshdesk.test.ts` verifies template discovery, actual Basic header placement, seven resource routes, opt-in stats, projection, same-tenant paging, cap/truncation signaling, malformed/permission/throttle responses and caller boundaries using synthetic responses.
No live helpdesk, API key, customer record or external message was used.
