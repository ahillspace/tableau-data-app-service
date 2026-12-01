# Slack organization reporting and public status

Data Apps read Audit Logs, SCIM resources, public status and Legal Holds through native Slack requests.
The [supplemental endpoint inventory](../src/extensions/slack/surfaces.json) records their base URLs, methods and authorization requirements.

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

## Read native Slack endpoints

Create definitions with the bases and credentials above, then use their definition IDs and paths relative to those bases.
Each call returns the provider's own HTTP status, headers and body.

```ts
const audit = await service.fetch("org-audit", "/logs?limit=100");
const users = await service.fetch("org-directory", "/Users?startIndex=1&count=100");
const status = await service.fetch("public-slack-status", "/current");
```

Use Audit Logs' returned cursor and SCIM's returned pagination fields to continue reading.
Read `/Groups` for SCIM groups and `/history` for public Slack status history.
Legal Holds uses form-encoded POSTs to paths such as `/admin.legalHold.policies.list`.
Check HTTP status and follow Slack's response conventions for the API in use.
For rate limits, respect Slack's `Retry-After` response header.

See the official [Audit Logs methods and filters](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/), [SCIM routes](https://docs.slack.dev/reference/scim-api/), [Slack Status responses](https://docs.slack.dev/reference/slack-status-api/), and [Legal Holds methods](https://docs.slack.dev/reference/legal-holds-api-reference/).
For anonymous Audit Logs schemas and actions, see [public metadata](slack-public.md).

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
