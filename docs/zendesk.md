# Zendesk Support

The `zendesk` package provides twelve named operations for ticket reporting, comments, users, organizations, field discovery, search, incremental exports and explicit ticket writes.
Every invocation makes one upstream request and returns one bounded page or object.
It never follows a returned pagination/file URL, retries a write, sends a live ticket automatically or changes a user's role.

## Tenant and credentials

Replace every reserved `https://zendesk.invalid` URL in the selected template with one exact `https://YOUR_SUBDOMAIN.zendesk.com` Support origin before saving.
Use the same origin for the API host, OAuth endpoints and each binding's `options.tenantOrigin`.
The named option requires a lowercase single-subdomain Zendesk origin, without a port, path, credentials, query or fragment.
Custom branded hosts and other Zendesk products require a separately verified native definition.
The generic package cannot compare an option against a dynamic definition at registration; the native router enforces the saved exact host allowlist when each operation makes its request.
No response URL is added to that allowlist.

| Template | Authentication and owner |
| --- | --- |
| `zendesk-oauth` | Preferred tenant-specific confidential authorization code with S256 PKCE; personal by default. |
| `zendesk-token` | Legacy/internal API-token compatibility using static Basic credentials; personal by default. |

Zendesk's current [security guidance](https://developer.zendesk.com/api-reference/introduction/security-and-auth/) marks API tokens deprecated and recommends OAuth.
An integration distributed to multiple Zendesk customers requires Zendesk's global OAuth process; the local template does not register a global OAuth client or establish distribution approval.
The same guidance distinguishes internal integrations from that distribution requirement.
Do not describe the Basic template as the recommended new multi-customer authentication path.

For API-token compatibility, the Basic username is the verified Zendesk email **with `/token` appended**, and the password is the API token:

```ts
await service.setCredential("zendesk-work", {
  kind: "basic", username: `${accountEmail}/token`, password: tokenFromSetup,
});
```

The service seals the credential and places the Basic Authorization header server-side.
Discard setup secrets from UI state after submission; never put them in operation options, URLs or app source.
A token's permitted role and tenant remain Zendesk's authority; `scopes: []` in a static definition does not broaden it.
Static API tokens are not automatically refreshed.

### OAuth setup and renewal

Create a confidential OAuth client in the intended Zendesk account and register the service's exact callback URI.
Set the client ID in the template and seal the client secret through the normal operator secret API.
The endpoints are the tenant's `/oauth/authorizations/new` and `/oauth/tokens`.
The service owns OAuth state, S256 challenge/verifier, JSON code exchange and client-secret placement in the token body.
PKCE plus a secret is supported for confidential clients in the [Zendesk PKCE guide](https://developer.zendesk.com/documentation/authentication/oauth-pkce/).
The [grant endpoint](https://developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/) documents HTTP 201 for a successful token creation; the template accepts that status rather than assuming HTTP 200.

The OAuth template requests `read` by default for reporting.
For ticket writes, add the appropriate `tickets:write` grant and complete authorization again; operation attachment itself does not grant a scope or change the connected user's role.
Zendesk supports resource-qualified grants as well as broader grants; choose the client/scopes that fit your internal or approved distribution setup.
Do not add `offline_access`: this is not the scope mechanism used by the Zendesk refresh-token contract.

For new grants that return expiry and refresh credentials, the template maps `expires_in`, `refresh_token` and scope; the service renews an expiring token and persists its replacement credentials.
Zendesk's [refresh-token guidance](https://developer.zendesk.com/documentation/authentication/refresh-token/) describes rotating tokens and 2026 expiry rollout.
An existing legacy OAuth token cannot be made refreshable merely by adding a local mapping; reconnect to establish a supported grant when needed.
If a response omits expiry, the service does not invent a TTL or promise proactive renewal.
An expired/invalid refresh grant requires Connect again.
No business request is replayed automatically after a provider error.

Personal ownership makes each viewer connect their own Zendesk identity through `service.connect(definitionId)`.
A shared definition is also supported when an operator deliberately supplies a token or completes OAuth for one Zendesk identity and chooses its audience.
Shared actions use that identity's role, not each viewer's Zendesk role, and a personal failure never falls back to shared access.
Tableau sign-in is not Zendesk authorization.

## Attach operations

Attach needed actions with `contractMajor: 1`, `enabled: true` and the exact tenant option.
For example, apply this map with `tdas definitions update zendesk-work operations.json` after replacing the reserved marker:

```json
{
  "operations": {
    "zendesk.tickets.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "tenantOrigin": "https://zendesk.invalid" }
    },
    "zendesk.search": {
      "contractMajor": 1, "enabled": true,
      "options": { "tenantOrigin": "https://zendesk.invalid" }
    },
    "zendesk.tickets.get": {
      "contractMajor": 1, "enabled": true,
      "options": { "tenantOrigin": "https://zendesk.invalid" }
    }
  }
}
```

Preserve existing enabled entries when replacing the operation map.
Add write/export bindings only when the intended connected identity has their applicable role and scopes.

| Operation | Input and result | Role/contract boundary |
| --- | --- | --- |
| `zendesk.tickets.list` | `pageSize`, optional `after`, `sort`; one ticket page and cursor `meta`. | [Tickets](https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/); agent-visible tickets, not every tenant ticket. |
| `zendesk.tickets.get` | `ticketId`; ticket including its current `updated_at`. | Uses Show Ticket visibility. |
| `zendesk.tickets.comments` | `ticketId`, `pageSize`, optional `after`; comment page and cursor metadata. | [Comments](https://developer.zendesk.com/api-reference/ticketing/tickets/ticket_comments/); private notes depend on role. |
| `zendesk.users.list` / `zendesk.users.get` | User reporting fields for a cursor page or an exact `userId`. | List access depends on the connected admin, agent or light-agent role. |
| `zendesk.organizations.list` / `zendesk.organizations.get` | Cursor page or exact `organizationId`. | [Organizations](https://developer.zendesk.com/api-reference/ticketing/organizations/organizations/); agent/custom-role restrictions apply. |
| `zendesk.ticket-fields.list` | Cursor page of system/custom field definitions. | [Ticket fields](https://developer.zendesk.com/api-reference/ticketing/tickets/ticket_fields/); visible fields can differ for end users. |
| `zendesk.search` | Query, bounded page, page size and optional sort. | [Search](https://developer.zendesk.com/api-reference/ticketing/ticket-management/search/); indexed results are not a complete export. |
| `zendesk.tickets.incremental` | Initial `start_time` **or** subsequent `cursor`, optional `per_page`/`support_type_scope`. | [Cursor ticket export](https://developer.zendesk.com/api-reference/ticketing/ticket-management/incremental_exports/); admins. |
| `zendesk.tickets.create` | Ticket subject and comment with explicit `public`; optional requester/organization/priority/custom fields. | Creates a real ticket and can run notification automation. |
| `zendesk.tickets.update` | `ticketId`, last-read `updated_stamp`, nonempty changes; can add a comment. | Always injects `safe_update: true`; conflict is not retried. |

The package does not substitute end-user Requests APIs when an agent endpoint is denied.
Use an explicitly designed native Requests workflow for end-user support journeys.
Named schemas project reporting data; comments omit attachment `content_url` and voice `recording_url` because these can point to external hosts.
They retain attachment IDs/names and never download attachments automatically.
Do not send Zendesk or service credentials directly to an attachment URL.

## Cursor pages and searchable queues

Ordinary list operations request cursor pagination with `page[size]`, default 100 and named maximum 100.
They return `meta.has_more` and nullable `meta.after_cursor`, without forwarding link objects.
Continue with the scalar after cursor on the same operation, definition, resource ID, page size and sorting choices.
The request is always reconstructed against the fixed tenant endpoint; a token that resembles a URL is still encoded as a parameter, never used as a destination.
No cursor grants independent access: each request uses the current connection and Zendesk role.
Cursor traversal is not a frozen snapshot while tickets/users change.
See [Zendesk cursor pagination](https://developer.zendesk.com/documentation/api-basics/pagination/paginating-through-lists-using-cursor-pagination/).

```ts
const queue = await service.capability<{
  results: Record<string, unknown>[]; count: number; nextPage: number | null; limit_reached: boolean;
}>("zendesk-work", "zendesk.search", {
  query: "type:ticket status:open priority:high", page: 1, per_page: 100,
});
```

Search uses offset-style pages and returns at most 1,000 records per query even when `count` is greater.
The named contract prevents requesting beyond that bound, computes a numeric `nextPage` and never follows `next_page` URLs.
`limit_reached: true` means the query's reported count exceeds the retrievable search cap; it does not establish a complete queue export.
Repeat the same query/page-size/sort when requesting `nextPage`.
Search indexing can lag newly created or updated records by several minutes.
For larger reporting sets, narrow the query by time or use the incremental export contract rather than treating search as a complete warehouse.

## Incremental exports and checkpointing

The initial export takes an integer Unix `start_time` more than one minute in the past.
The package rejects a current/future initial time before making a request.
Zendesk withholds the most recent minute to avoid race conditions, so `end_of_stream: true` is not a real-time freshness guarantee.
The default `support_type_scope` is explicitly `all`, avoiding the upstream default's agent-only subset; choose `agent` or `ai_agent` only when the app wants that subset.
Keep that scope and the tenant/identity consistent with the saved cursor.
Deleted tickets remain in the upstream stream; this operation does not silently exclude deletion activity.

```ts
const first = await service.capability<{
  tickets: Record<string, unknown>[]; after_cursor: string; end_of_stream: boolean;
}>("zendesk-work", "zendesk.tickets.incremental", {
  start_time: 1577836800, per_page: 100, support_type_scope: "all",
});
// After processing this page durably, save first.after_cursor as the next checkpoint.
const next = await service.capability("zendesk-work", "zendesk.tickets.incremental", {
  cursor: first.after_cursor, per_page: 100, support_type_scope: "all",
});
```

The input requires either `start_time` or `cursor`, never both.
Subsequent pages **and subsequent export runs** use the last `after_cursor`, including the final page where `end_of_stream` is true.
Do not substitute a normal list's `meta.after_cursor`, a URL, or a guessed timestamp into this checkpoint contract.
Persist a checkpoint only after the page is durably processed, and make your own ingestion idempotent for interrupted/repeated work.
The package does not create a durable sync service or advance a checkpoint for the app.
Incremental endpoints have their own documented rate limit; honor 429/`Retry-After`, and schedule a later run after reaching the current end.
See [incremental export workflow](https://developer.zendesk.com/documentation/api-basics/working-with-data/using-the-incremental-export-api/).

## Explicit writes and collision recovery

Ticket creation/update can execute triggers and send notifications; `public: false` is an internal note, not a promise that no account automation runs.
The named comment input requires an explicit `public` boolean rather than inheriting Zendesk's remembered visibility default.
Creating comments uses the Tickets API's `comment` field, not a fictitious comment-create endpoint.
Named create/update comments accept at most 64,000 UTF-8 bytes, including for multilingual text and emoji.
This conservative byte bound stays within Zendesk's [documented 64 kB body limit](https://developer.zendesk.com/api-reference/ticketing/tickets/ticket_comments/#body-size-limits), above which Zendesk silently truncates comments without an error.
Oversized bodies fail before sending, and TDAS sends accepted comment text unchanged.
Use a requester ID deliberately when creating a ticket for a specific customer.

Read the current ticket first, retain its `updated_at` and use that exact value as `updated_stamp`:

```ts
const current = await service.capability<{
  ticket: { id: number; updated_at: string };
}>("zendesk-work", "zendesk.tickets.get", { ticketId: selectedTicketId });
const changed = await service.capability("zendesk-work", "zendesk.tickets.update", {
  ticketId: current.ticket.id,
  updated_stamp: current.ticket.updated_at,
  ticket: { comment: { body: "The report has been reviewed.", public: false } },
});
```

The handler sends `safe_update: true` with that timestamp for every named update.
HTTP 409 becomes `zendesk-update-conflict`; read the fresh ticket and let the application reconcile its intended change rather than resubmitting automatically.
The [safe-update guide](https://developer.zendesk.com/documentation/ticketing/managing-tickets/creating-and-updating-tickets/) describes this collision protection.
A successful create/update preserves the returned ticket and available audit ID.
A transport interruption can leave an unknown mutation outcome; retain confirmed IDs and inspect Zendesk before creating another ticket or duplicate comment.

## Native alternatives and verification

Other ticket payloads, Views, side-loads, attachments, specialized search/export APIs and other Zendesk products remain native API features.
For example:

```ts
const response = await service.fetch("zendesk-work", "/api/v2/views.json", {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Zendesk HTTP ${response.status}`);
const views = await response.json();
```

Native responses preserve provider status/body and use manual redirect handling.
Named operations use the shared 8 MiB decoded JSON bound, validate success envelopes and normalize HTTP failures without copying arbitrary diagnostics.
Valid whole-seconds `Retry-After` is retained for 429; neither path automatically retries a business request.
Choose smaller page sizes when reporting responses exceed the named bound.

`test/zendesk.test.ts` checks exact tenant setup, Basic email/token placement with synthetic material, twelve operation contracts, cursor encoding, export checkpoint/end-of-stream/lag, the search cap, create HTTP 201, explicit visibility, safe update/409 and no retries.
A synthetic test uses the real protocol functions for confidential PKCE JSON code exchange, token HTTP 201, expiry and rotating refresh mapping at the exact tenant endpoint.
The local API test checks UTF-8 comment byte limits for both writes, unchanged accepted text and rejection before provider dispatch.
The [local test prerequisites](running.md#test), including Postgres and Redis, must be installed.
Run the following local checks.

```sh
npm run build
node --test --test-global-setup=test/support/global.ts --test-concurrency=1 test/zendesk.test.ts
```

The global setup starts private local Postgres and Redis processes for the synthetic API fixture.
The tests do not prove live OAuth consent, legacy-token availability, tenant roles, indexing freshness, notification rules, collision timing or a deployed incremental checkpoint.
No real credential, customer ticket, user, comment or notification was created.
