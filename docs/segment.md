# Segment Public API reporting

`segmentProvider` exports twelve opt-in reporting reads from `src/extensions/segment/operations.ts`.
Templates `segment` and `segment-eu` use a sealed workspace-specific Public API bearer token for the US and EU origins respectively.
Create a Public API token in Workspace Settings -> Access Management -> Tokens with only the required read roles/resources.
Config API tokens and analytics Source write keys are different credentials and must not be used here.
No Analytics HTTP ingestion, identity event submission, source write key or destination credential is exposed by this package.

Set the installed operation's `region` option to `us` or `eu` to match its definition.
The fixed origins are `https://api.segmentapis.com` and `https://eu1.api.segmentapis.com`.
A token's Workspace is determined by Segment authorization; callers cannot override a Workspace ID or transport host.
Regional option/definition alignment is enforced by the upstream router's authorized origins; discovery checks authentication compatibility rather than validating that option against the definition.
A Public API region is a workspace residency choice, not a warehouse's cloud region.
Warehouse connection settings, including potential cloud-host configuration, are deliberately omitted rather than inferred as reporting facts.

| Operation | Purpose |
| --- | --- |
| `segment.sources.list`, `sources.get` | Source instances, catalog identity, enabled state and labels |
| `segment.destinations.list`, `destinations.get` | Destination instances, source joins and catalog identity |
| `segment.warehouses.list`, `warehouses.get` | v1 warehouse identity, enabled state, Workspace and catalog identity |
| `segment.warehouses.list-v2`, `warehouses.get-v2` | v2 credential-backed warehouse identity, name and timestamps |
| `segment.tracking-plans.list`, `tracking-plans.get` | Plan identity, type, description and dates |
| `segment.tracking-plans.rules` | Rule keys/types/versions and full JSON Schema |
| `segment.tracking-plans.sources` | Sources attached to a plan |

Every operation uses the `segment.` prefix.
The inspected official Public API OpenAPI document is version `74.1.0`.
Ordinary operations explicitly request `application/vnd.segment.v1+json`; the two v2 warehouse operations explicitly request `application/vnd.segment.v2+json`.
This avoids implicit fallback to an alpha/beta endpoint when a stable representation is expected.
Warehouse v1 and v2 are separate named representations because v2 derives settings from a Credential and does not return v1 catalog metadata.
Neither representation returns connection settings or credential references.
Source `writeKeys`, source/destination settings, integration option defaults, logos and arbitrary returned provider fields are stripped from named results even when the token has admin access.
Business tracking-rule JSON Schema remains intact, including ordinary schema links; these links are never fetched or used as transport destinations.

Every list call sends documented dotted query keys `pagination.count` and optional `pagination.cursor`.
Count defaults locally to 100 and is bounded to the documented pagination range 1-1000.
Native pagination preserves current/next/previous cursor values and optional total entries, including a null next cursor.
Cursors are opaque and must be returned unchanged to the same operation, region and filters.
No automatic page walking, inferred totals or claim of complete inventory is made.
IDs have no invented provider-specific syntax; inputs are bounded and URL encoded, with dot path segments and control characters rejected.
Labels can represent resource access grouping and should not be treated as an independent authorization decision by a Data App.

Tracking Plan operations require the Workspace's Protocols product feature and relevant Tracking Plan/Source read permissions.
An absent entitlement can prevent reads even with a valid token.
Enabled resource state and a valid tracking rule are configuration observations, not proof of delivery success or absence of validation violations.
No live event payloads, delivery metrics, profile identity data, schema modifications, source/destination creation or secret administration are included.

Responses are bounded to 8 MiB, validated and projected; malformed results fail closed.
Permission/not-found/validation failures retain their upstream HTTP status through `segment-http-error`, without raw provider diagnostics.
HTTP 429 produces `segment-rate-limited` with a validated integer `Retry-After` seconds hint when supplied.
Segment limits vary by token, endpoint, quota and concurrency; the package does not invent one fixed global request rate.
No request or business action is retried or replayed.

Five synthetic tests cover installation, regional origin/media version, dotted cursor encoding, secret projection, v2 warehouse differences, tracking schema fidelity and provider errors.
No live credentials or authenticated Workspace call was used.
Evidence: [official Public API schema/documentation](https://docs.segmentapis.com/), [token setup and regions](https://docs.segmentapis.com/tag/Getting-Started/), [versions](https://docs.segmentapis.com/tag/Versioning/), [pagination](https://docs.segmentapis.com/tag/Pagination/), [tracking plans and entitlements](https://docs.segmentapis.com/tag/Tracking-Plans/), [warehouses](https://docs.segmentapis.com/tag/Warehouses/), and [rate limits](https://docs.segmentapis.com/tag/Rate-Limits/).
