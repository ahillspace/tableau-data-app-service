# Slack organization reporting and public status

The supplemental Slack operations read Audit Logs, SCIM resources, public service status and Legal Holds metadata.
They are separate from the ordinary Web API method index because their base URLs, credentials or response envelopes differ.
Each operation makes one request and returns one native JSON response, capped at 8 MiB.
There is no automatic pagination, polling, retry, synchronization or credential acquisition.

## Connection boundaries

| Template | Exact API base | Authentication and prerequisite |
| --- | --- | --- |
| `slack-audit` | `https://api.slack.com/audit/v1` | Static Bearer user token associated with an Enterprise organization owner, granted `auditlogs:read` and installed at organization level. |
| `slack-scim` | `https://api.slack.com/scim/v2` | Static Bearer OAuth user token with `admin`; Business+ or Enterprise, with Slack's required administrator/owner role. Enterprise app installation requires an Org Owner. |
| `slack-status` | `https://slack-status.com/api/v2.0.0` | Anonymous public API; no Slack token or workspace installation. Tableau service identity and definition audience still apply. |
| Existing specially configured user definition | `https://slack.com/api` | Legal Holds requires Enterprise organization access and `admin.legal_holds:read`. Ordinary Slack user/bot scopes do not establish that authority. |

The new templates are opt-in and do not expand either default Slack definition.
Their empty audiences must be filled with the intended trusted sites before use.
Static templates accept an independently acquired token through the existing write-only credential setup; scope metadata does not mint scopes or validate upstream entitlement.
Choose shared or personal ownership deliberately before creating a definition; the supplied templates default to shared.
With shared organization credentials, every viewer in the audience can act with that credential's upstream access.
The anonymous template retains the standard placement configuration, but a `none` authentication connection has no credential to place.
No new authentication protocol is introduced.

Sources: Slack's [Audit Logs setup](https://docs.slack.dev/admins/audit-logs-api/), [SCIM setup](https://docs.slack.dev/admins/scim-api/), [public Status API](https://docs.slack.dev/reference/slack-status-api/) and [Legal Holds reference](https://docs.slack.dev/reference/legal-holds-api-reference/).

## Read one page

Operators attach the corresponding named operation with contract major `1`, enabled state and empty options through the ordinary definition operation bindings.
The browser then uses the existing service SDK:

```ts
const audit = await service.capability("org-audit", "slack.audit.logs.list", {
  limit: 100,
  oldest: 1700000000,
  action: ["user_login", "file_uploaded"],
});

const users = await service.capability("org-directory", "slack.scim.users.list", {
  startIndex: 1,
  count: 100,
  filter: 'userName eq "someone@example.invalid"',
});

const status = await service.capability("public-slack-status", "slack.status.current", {});
```

Definition IDs in this example are illustrative; create and bind your actual definitions first.
The operation contracts advertise the input and output JSON schemas and concrete host requirements.

| Operation | Request and input | Response and continuation |
| --- | --- | --- |
| `slack.audit.logs.list` | `GET /logs`; `limit` 1-9999 (default 100), optional `oldest`, `latest`, `cursor`, `actor`, `entity` and array `action` of at most 30 names. | `entries` with optional `response_metadata.next_cursor`; pass the returned cursor explicitly. |
| `slack.scim.users.list` | `GET /Users`; `startIndex` starts at 1, `count` 1-1000 (default 100), optional native SCIM `filter`. | SCIM 2.0 `Resources`, `schemas`, `totalResults`, `startIndex`, `itemsPerPage`. |
| `slack.scim.groups.list` | `GET /Groups`; same pagination and optional native filter. | Same SCIM list envelope. |
| `slack.scim.users.get` | `GET Users/{id} (relative to the SCIM base)`; required resource `id`. | One SCIM resource with `id` and `schemas`. |
| `slack.scim.groups.get` | `GET /Groups/{id}`; required resource `id`. | One SCIM group with `id` and `schemas`. |
| `slack.status.current` | `GET /current`; empty input. | Object with `status` and `active_incidents`. |
| `slack.status.history` | `GET /history`; empty input. | Native incident array; no invented paging parameters. |
| `slack.legal-hold.policies.list` | Form `POST /admin.legalHold.policies.list`; `limit` 1-1000 (default 100), optional `cursor`, optional `status` (`ACTIVE` or `RELEASED`). | `ok`, `policies`, optional `response_metadata.next_cursor`. |
| `slack.legal-hold.policies.info` | Form `POST /admin.legalHold.policies.info`; required `policy_id`. | `ok` and `policy`. |
| `slack.legal-hold.entities.list` | Form `POST /admin.legalHold.entities.list`; required `policy_id`, same paging, optional boolean `include_deleted`. | `ok`, `entities`, optional `response_metadata.next_cursor`. |

Use the returned SCIM pagination fields to decide the next `startIndex`; stop when the returned page and `totalResults` indicate completion.
A changing directory can change between pages, so a sequence of reads is not a transactional snapshot.
SCIM filter semantics remain Slack's responsibility; the operation bounds the string and encodes it as one query parameter.
The response is not required to contain Web API's `ok` field for Audit Logs, SCIM or Status.
Slack can return more Audit Log entries than `limit` when timestamps coincide; the byte cap still applies.
Status history is a bounded fetch, not a durable incident archive.
Slack recommends polling current status no more often than once per minute.

See the authoritative [Audit Logs filters](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/), [SCIM routes and envelopes](https://docs.slack.dev/reference/scim-api/) and [Status responses](https://docs.slack.dev/reference/slack-status-api/).
The Legal Holds reference uses plural `legalHolds` in its scope summary but singular `admin.legalHold` in its actual method URLs; these operations follow the method URLs and form encoding documented there.

## Other documented endpoints

[The machine-readable supplemental inventory](../src/extensions/slack/surfaces.json) records every endpoint below with its exact base, HTTP verb, source and named-operation ID where implemented.
A null named-operation ID means this package supplies no named helper; native routing remains available when an authorized definition permits the destination.
It does not mean a viewer has the required Slack entitlement or permission.

- Audit Logs `/schemas` and `/actions` are available as anonymous named operations through a separate public definition; see [public metadata](slack-public.md).
  Audit Logs itself is read-only and does not expose message contents.
- SCIM offers resource metadata GETs plus user/group create (`POST`), update (`PATCH`, `PUT`) and delete (`DELETE`) endpoints.
  User deletion deactivates a user; group deletion removes the group.
  The named package supplies only user/group reads.
- Legal Holds additionally provides policy activate, create, release and set, plus entity add/remove, all under the same stock Web API base with write scopes.
  Those mutations are inventoried but have no named implementation here.
- Status has only the documented current/history reads in this inventory.

Sources: [Audit Logs behavior](https://docs.slack.dev/admins/audit-logs-api/), [SCIM endpoint reference](https://docs.slack.dev/reference/scim-api/) and [Legal Holds methods](https://docs.slack.dev/reference/legal-holds-api-reference/).

## Failure and verification boundaries

HTTP 429 produces `slack-rate-limited`, with `retryAfterSeconds` when `Retry-After` is a valid nonnegative safe integer.
Other unsuccessful HTTP statuses, including redirects, produce `slack-http-error`.
A Web API-style `ok: false` response produces `slack-api-error`; malformed JSON or a mismatched envelope produces `slack-invalid-response`.
Over-limit bodies produce `slack-response-too-large`.
Provider response text is not copied into error messages, and neither the handler nor the native transport follows a supplied redirect or retries the request.
The shared error contract preserves that an upstream request may have been sent.
SCIM error bodies and Audit Logs errors are not incorrectly treated as Web API success responses.
Audit and SCIM rate budgets can apply across the organization rather than independently per Data App; consult the [Audit Logs rate rules](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/) and [SCIM rate rules](https://docs.slack.dev/reference/scim-api/rate-limits/).

`node --test test/slack-enterprise.test.ts` executes mocked transport coverage for every named route, each distinct envelope, filter encoding, explicit pagination, form POSTs, input boundaries, HTTP/429/refusal/redirect errors, secret-free error messages, response byte bounds, template validation and inventory-to-implementation references.
These tests establish local request/response behavior, not a live Enterprise installation's entitlement, token roles or Slack acceptance.
No private workspace requests, provider credential acquisition, live mutations, deployment or runtime claims are part of this verification.


## Daily member and public-channel analytics

`slack.admin.analytics.get-file` reads the compressed export returned by Slack's `admin.analytics.getFile` method.
Install an eligible organization-level app, authorize an admin user with `admin.analytics:read` and bind the operation to the intended Data App audience.
Slack controls report availability by plan, grant and requested date.

| Selection | Result |
| --- | --- |
| `{ "type": "member", "date": "2026-01-15" }` | One row per member, with organization and member IDs, activity flags and available message, file, huddle and search counts. |
| `{ "type": "public_channel", "date": "2026-01-15" }` | Channel IDs, membership and activity counts, channel type and external-sharing indicators for the UTC date. |
| `{ "type": "public_channel", "metadata_only": true }` | Channel IDs, names and metadata dates, suitable for joining daily channel observations. |

The export operation checks the complete gzip and JSONL payload before returning rows.
Both compressed and decoded payloads are limited to 8 MiB, with at most 10,000 records.
For larger organization exports, use the native route and stream the compressed file.
The named result omits member emails, channel topics and external organization domains.
An unavailable day or denied grant produces a structured error.
[Slack analytics export reference](https://docs.slack.dev/reference/methods/admin.analytics.getFile/)
