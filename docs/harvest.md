# Harvest time and project reporting

The `harvest` package provides eight read operations for account discovery, project/client/user metadata, time entries and project time reports.
It uses the current Harvest API v2 and a separately installed Personal Access Token (PAT).
It does not start/stop timers, create/edit time entries, submit timesheets, create invoices or change projects/users.
Each invocation makes one upstream GET with no automatic retry or background synchronization.

## Personal access token setup

Create a PAT through the authorized user's Harvest ID developer settings and seal it through the normal token credential setup.
The template places it as `Authorization: Bearer TOKEN`.
Harvest explicitly supports PATs for custom reporting scripts in its [authentication reference](https://help.getharvest.com/api-v2/authentication-api/authentication/authentication/).
This is not a username/password login or legacy API v1 Basic-auth integration.
Do not use the documented query-string token alternative, copy credentials into app code or put them in binding options.
Static PATs do not refresh; replace a rotated or revoked token through normal credential setup.

The template has two exact API bases:

| Base | Purpose |
| --- | --- |
| `https://api.harvestapp.com/v2` | Account-scoped Harvest reads. |
| `https://id.getharvest.com/api/v2` | Authorized account discovery only. |

No tenant wildcard, custom host, Forecast endpoint or provider-returned URL becomes automatically authorized.
The native router's exact allowlist remains authoritative.
For normal reporting bindings, set public `options.accountId` and `options.userAgent`.
For account discovery, set only `options.userAgent`.
The package sends `Harvest-Account-Id` only for account-scoped requests and the required identifying User-Agent for every request.
For example, use `ReportingApp (ops@example.test)` with a real maintained application contact when deployed.
Harvest's [general API guide](https://help.getharvest.com/api-v2/introduction/overview/general/) documents the required header format.
These are public routing/application-identification facts, not secrets.

Account discovery returns authorized account IDs, names and product types, omitting the user's email/profile.
Select a returned account whose product is `harvest`, then fix that ID on subsequent bindings.
A PAT can access multiple accounts according to its owner's actual authority, so the fixed header is necessary even when an organization has only one current account.
It is not permission to access an unrelated account.
The preset defaults to personal ownership.
Shared ownership deliberately uses one authorized user's PAT for the configured audience, not each viewer's own Harvest identity.
Harvest role/access rules remain authoritative and may restrict users, time entries or reports.
Named read-only operations do not turn a PAT's upstream `all` scope into a read-only credential.

## OAuth distinction

Harvest supports a separate registered OAuth2 application flow for integrations used by other people, including product/account selection and refresh tokens.
This preset deliberately implements the supported pre-issued PAT reporting path rather than claiming it performs that OAuth consent.
The service's `connect` mechanism does not mint a Harvest PAT or implement Harvest's implicit browser flow.
For a distributed multi-user OAuth application, register the intended Harvest-only product and implement the vendor's server-side authorization-code setup with its required request headers and explicit account selection.
Do not invent granular `harvest:read` scopes: the vendor documents account scopes such as `harvest:ACCOUNT_ID` and `harvest:all`, with roles determining available operations.
The provider does not reuse a Harvest browser session, store login passwords or call Forecast with a Harvest account selector.

## Eight operations

| Operation | Request |
| --- | --- |
| `harvest.accounts.list` | GET Harvest ID `/accounts`, without an account selector. |
| `harvest.projects.list` | GET Harvest `/projects`, one active/archived filtered page. |
| `harvest.projects.get` | GET `/projects/{id}`, compact metadata. |
| `harvest.clients.list` | GET `/clients`, one identity page. |
| `harvest.users.list` | GET `/users`, one name/role-flag page. |
| `harvest.time-entries.list` | GET `/time_entries`, one bounded date window with optional user/project filters. |
| `harvest.time-entries.get` | GET `/time_entries/{id}`, one entry's reporting fields. |
| `harvest.reports.projects` | GET `/reports/time/projects`, one date-bounded project total page. |

See [projects](https://help.getharvest.com/api-v2/projects-api/projects/projects/), [clients](https://help.getharvest.com/api-v2/clients-api/clients/clients/), [Harvest API index](https://help.getharvest.com/api-v2/), [time entries](https://help.getharvest.com/api-v2/timesheets-api/timesheets/time-entries/) and [time reports](https://help.getharvest.com/api-v2/reports-api/reports/time-reports/).
Project/user metadata omits personal email, cost/billing rates, avatar URLs and private notes.
Time entries omit free-form notes, external reference URLs and individual billing/cost rates while retaining hours, dates, state flags and compact user/client/project/task identities.
Reporting names and project totals are still business data subject to the connected user's permission and the app's audience policy.
The package is a compact reporting contract, not a full Harvest account export.

## Vendor-provided pagination

Local `perPage` is 1-200, default 100, below Harvest's documented maximum of 2,000.
Paginated outputs contain `items`, `nextCursor` and compact `pagination` counts.
Unavailable page numbers, page sizes and totals are returned as null.
`nextCursor` is the validated upstream `links.next` URL or null, not a synthesized numerical next page.
Harvest's [pagination guide](https://help.getharvest.com/api-v2/introduction/overview/pagination/) explicitly directs clients to use those links because the service can switch between page and cursor mechanisms.

The provider validates the link before returning it and again before using it.
It requires the same HTTPS Harvest origin, exact v2 resource path and original filters/per-page size, while allowing a single provider page or opaque cursor and the provider's pagination reference parameter.
Foreign hosts, changed resources/filters, credentials/fragments, duplicate parameters and mixed page/cursor destinations are rejected.
The operation then uses only that validated relative resource/query against the fixed host.
It never follows an arbitrary URL or sends the token to a returned hostname.
The current connection and fixed account header remain the authority; the cursor is not a signed TDAS account entitlement.
Keep the same binding, account, date window, filters and page size throughout a scan.
When the next link is null, the scan ends; counts alone do not authorize another request.
Concurrent edits can affect reporting completeness, and paging is not a snapshot transaction.

## Project time reporting recipe

Attach the relevant operations to a definition such as `harvest`, with its intended account and application User-Agent fixed in options.
Use the existing SDK:

```ts
const first = await service.capability<{
  items: { project_id: number; project_name: string; total_hours: number;
    billable_hours: number; currency?: string | null; billable_amount?: number | null }[];
  nextCursor: string | null;
}>("harvest", "harvest.reports.projects", {
  from: "2026-11-01", to: "2026-11-24", perPage: 100,
});
renderProjectHours(first.items);
if (first.nextCursor) {
  const next = await service.capability("harvest", "harvest.reports.projects", {
    from: "2026-11-01", to: "2026-11-24", perPage: 100, cursor: first.nextCursor,
  });
  renderReportPage(next);
}
```

Both dates are explicit ISO calendar dates in the SDK contract and are sent in the vendor's documented compact date form.
The local inclusive date window is at most 365 days; split larger reporting periods explicitly.
The upstream report API likewise restricts its reporting timeframe.
Time-entry listing uses the same local window bound and can additionally filter by project/user ID.
The provider does not combine pages or currencies, calculate exchange rates, start timers or silently fetch every account.
Harvest returns `currency` and `billable_amount` only when the connected user can view billable rates and amounts.
These fields can be omitted or null; hours and pagination remain available without them.
Treat unavailable amounts as unknown, and do not substitute zero or infer a currency.
Do not sum `billable_amount` across different currencies as one monetary total.
Running timers can change hours while a scan is in progress; report state flags and the retrieval context accordingly.
A time report is not an invoice or a guarantee that a billable amount was charged or paid.

Use native `service.fetch` for other separately reviewed Harvest resources on the same configured bases.
Raw native results can include fields deliberately excluded from these named projections, so handle permissions and sensitive content accordingly.
HTTP failures, 429, malformed/oversized JSON, mismatched IDs and invalid pagination fail with normalized errors.
There is no automatic retry, fallback to query-string authentication or attempt to access another account after a failure.

## Verification

Six synthetic tests capture all eight request contracts, Bearer placement, account/User-Agent headers and discovery without account selection.
They exercise provider page/cursor links, foreign/mutated next links, date bounds, compact field projection, malformed pagination and one-request HTTP429 handling.
Biome and TypeScript pass locally.
No Harvest token, user credentials, account records, live timer, invoice or write was accessed.
These tests establish protocol and local boundaries, not a live account's role permissions, OAuth consent or report freshness.
