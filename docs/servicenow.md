# ServiceNow Table API

The ServiceNow package reads and explicitly writes selected business records through the standard Table API.
It binds each operation to one exact instance and business table and returns only selected fields.
It does not administer credentials, discover every table, bypass domain separation, delete records or replace whole records with PUT.

## Connection and instance setup

Choose `servicenow-basic` for a dedicated integration username/password or `servicenow-oauth-token` for an independently acquired OAuth access token.
Both use existing static credential setup, with native Basic or Bearer authorization respectively.
Neither template implements OAuth token acquisition/refresh, interactive MFA or external identity-provider sign-in.
Replace expired OAuth credentials through the existing write-only connection setup.
ServiceNow documents Basic and OAuth for inbound REST; instance authentication policies and roles still apply.
See [REST authentication and access](https://www.servicenow.com/docs/r/api-reference/rest-api-explorer/c_RESTAPI.html) and [inbound OAuth](https://www.servicenow.com/docs/r/platform-security/authentication/oauth-inbound.html).

The shipped API base is the reserved placeholder `https://tenant.invalid/api/now/v2/table/incident`.
Replace it with the intended instance's exact table base before saving a credential, and set the trusted-site audience.
For example, `https://example.service-now.com/api/now/v2/table/incident` illustrates the standard form.
The templates default to personal ownership; select shared ownership deliberately if audience members should act as one integration identity.
A valid credential does not establish permission to every table, field or operation.

This named package supports standard HTTPS `<instance>.service-now.com` origins with no wildcard, port, credentials, path or query in its origin option.
It does not add a US-region selector, require Microsoft identity or assume that Azure, government, custom-domain or other instance URL forms are interchangeable with that standard host.
Other domains require their own verified native definition and are outside these named helpers' hostname contract.
ServiceNow's [instance login documentation](https://www.servicenow.com/docs/r/platform-user-interface/t_LoggingIn.html) identifies the standard instance URL format.

## Bind a table and allowed fields

Each operation uses contract major `1` and operator-controlled options:

```json
{
  "instanceOrigin": "https://example.service-now.com",
  "table": "incident",
  "readFields": ["sys_id", "number", "short_description", "state", "sys_updated_on"],
  "writeFields": ["short_description", "description", "state", "priority", "assigned_to"]
}
```

The allowed table choices are `incident`, `problem`, `change_request`, `sc_request`, `sc_req_item` and `sc_task`.
`incident` is the default; configuration, identity, OAuth, credential and arbitrary system tables are not named-operation targets.
Scoped or custom tables can use a separately verified native definition; they are not silently included by a broad table-name pattern.
Fields must be direct column names, so dot-walking into related configuration or credential objects is unavailable in these helpers.
Write-field options also reject system `sys_` fields and names containing password, secret, credential or token.

The operation selects `${instanceOrigin}/api/now/v2/table/${table}` as its concrete API base.
Keep the corresponding exact table base in the saved definition.
A different instance/table option cannot widen that saved host/base boundary; a destination change requires redefinition and reconnecting.
Business inputs cannot supply a table, host, version or arbitrary headers.
The binding restrictions govern named operations; native routing remains governed by the saved definition's allowed bases and the upstream credential.

Read requests can select a subset of `readFields`; `sys_id` is always requested for stable record identity.
The helper also projects the response to those selected fields in case the provider returns extra fields.
Reference values retain `value` and `display_value` where returned, while reference `link` URLs are removed and never followed.
Missing ACL-protected fields remain absent rather than being synthesized as empty values.
These controls do not guarantee that human-entered business text contains no sensitive information.

## Workflows

The package exports `servicenowProvider` with four operations:

| Operation | Input and behavior |
| --- | --- |
| `servicenow.records.list` | Optional encoded `query`, `offset`, `limit`, selected `fields`, and `displayValue`; reads one page from the bound business table. |
| `servicenow.records.get` | Required 32-hex-character `sys_id`; reads selected fields from one exact record. |
| `servicenow.records.insert` | Required nonempty `values` object containing permitted raw field values; inserts one record. |
| `servicenow.records.update` | Required `sys_id` and permitted nonempty `values`; PATCHes only the supplied fields. |

The package pins the documented `v2` Table API route so an empty collection query uses the v2 HTTP 200/empty-result behavior.
Verify v2 availability in your instance's REST API Explorer before setup.
GET, POST and PATCH use JSON; inserts normally return HTTP 201 and updates HTTP 200.
Writes use actual stored field values (`sysparm_input_display_value=false`), so provide reference `sys_id` values and actual choice values rather than ambiguous display names.
Values can be strings, finite numbers, booleans or null, but ServiceNow's field dictionary, ACLs and business rules decide which values are valid and writable.
Each write accepts 1-100 permitted fields and at most 500000 serialized body bytes.
No automatic field discovery, record-number resolution, bulk mutation or retries are performed.
See the official [Table API reference](https://www.servicenow.com/docs/r/api-reference/rest-apis/c_TableAPI.html).

```ts
const page = await service.capability("my-servicenow", "servicenow.records.list", {
  query: "active=true^ORDERBYsys_id",
  fields: ["number", "short_description", "state"],
  displayValue: "all",
  offset: 0,
  limit: 25,
});
```

Use your actual definition and intended query.
List paging defaults to 25 records and allows 1-100 per request.
`displayValue` accepts `"false"` for stored values, `"true"` for display values or `"all"` for both.
Display formatting can depend on field type, user locale/time zone and the caller's encryption context.
The helper does not coerce displayed dates back into stored UTC values or use display labels as record identities.

## Query validity, ACLs and pagination

`query` is ServiceNow's encoded-query language, not SQL and not a locally parsed expression.
The helper encodes it as one `sysparm_query` parameter and does not rewrite its conditions or evaluate embedded server expressions locally.
ServiceNow documents that invalid portions of a query can be ignored, leaving the valid portion to return a broader record set.
The instance property `glide.invalid_query.returns_no_rows` changes invalid-query behavior across the instance; the helper neither changes that property nor assumes its value.
Validate field names and expected filter behavior against the target instance before relying on a query for a precise cohort.
A successful response is not proof that every query clause was accepted.

Table API access depends on roles, ACLs and whether the table permits web-service access.
Field ACLs can remove fields, while row ACLs can remove records.
ServiceNow applies `sysparm_limit` before row ACL evaluation, so a short or empty returned page does not by itself establish that the query has no more records.
Invalid requested field names can also be ignored by the provider; omitted fields must not be treated as confirmed empty data.
See [REST table access](https://www.servicenow.com/docs/r/api-reference/rest-api-explorer/c_RESTAPI.html) and the Table API's query/limit contract.

Named list results include the requested `offset`/`limit` and a valid `X-Total-Count` value as `total` when supplied.
That count is the provider's query count, not an independently verified count of ACL-visible records.
Advance offsets deliberately using the requested limit and a known bounded query scope; the helper does not infer `hasMore`, drain pages or follow the provider's Link URLs.
Concurrent edits can move rows between offset pages, so an offset sequence is not a transactional snapshot.
Use stable ordering appropriate to the instance and your extraction requirement.

## Outcomes and recovery

Results contain `outcome`, `httpStatus`, selected `result` data when verified and a known `sys_id` where available.
Provider HTTP statuses are retained inside the named result; the service's capability transport returns that structured result.
HTTP failures, including 401/403/404/429, have `outcome: "failed"` and a generic message; a valid `Retry-After` delay in seconds or HTTP-date form is retained without retrying.
Provider free-form error bodies are not reflected into named errors.
A connection may be valid while the user lacks a specific table/field permission.

Malformed responses, transport failures or unverified successful writes produce an explicit `unknown` outcome.
A create that reports success but returns no readable `sys_id` is also unknown for identity/recovery purposes.
Confirmed IDs survive later field-validation failures; updates retain their requested ID after uncertainty.
If a returned stored identity is malformed or differs from the requested `sys_id`, the helper returns unknown without a verified result.
Identity comparison ignores letter case and uses raw values or a wrapper's `value`, never display-only labels.
An ACL-omitted identity remains absent; a display-only response cannot confirm a newly created record's ID.
A successful Table API transport response does not prove every submitted field was applied: business rules, the dictionary and ACLs remain authoritative, so inspect the returned fields or perform a deliberate follow-up read when the workflow requires it.

Insert and update reject integer numbers outside JavaScript's safe integer range before sending a request.
Send large business identifiers as strings to preserve their exact digits; finite fractional numbers and safe integer numbers remain supported.

Insert and update are never replayed automatically.
After a lost insert response, inspect the instance for the intended record before submitting again; the Table API workflow here has no invented idempotency key.
No delete, domain bypass, configuration-table write or credential administration operation is provided.

## Native access and verification

The same definition supports native requests under its saved exact instance/table base using `service.fetch`.
Native routing preserves ServiceNow's original statuses, headers, error text and field envelopes and does not apply named field projections.
Other tables, OAuth acquisition endpoints or scripted REST APIs need their own deliberate saved destination and authorization setup.
A returned reference URL does not widen the current definition's authority.

`test/servicenow.test.ts` exercises synthetic registry/template/wire behavior and authenticated HTTP writes.
The checks verify Basic/Bearer placement, exact host/table bounds, all four routes, v2 statuses, encoded queries, paging/display parameters, field restrictions, ACL omissions, response projection, safe HTTP failures, confirmed IDs and uncertain mutations without replay.
HTTP write checks also verify unsafe numeric identifier rejection before sending, exact string identifiers and ordinary fractional values.
Typecheck and targeted Biome checks passed for the addition.
No live instance authentication, private records, real inserts/updates or paid operations were used.
Instance dictionaries, authentication policies, ACL/business-rule behavior and live mutation acceptance remain untested.
