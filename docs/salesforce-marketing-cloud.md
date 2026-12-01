# Salesforce Marketing Cloud Engagement reporting

The `salesforce-marketing-cloud` provider is separate from Salesforce Platform and Marketing Cloud Next.
Use an Installed Package server-to-server integration with only `data_extensions_read` and seal the client secret through TDAS custody.
The preset uses `sfmc-identity`: JSON client credentials to the exact package Authentication Base URI plus `/v2/token`.
`account_id` is a required operator-fixed decimal MID in token configuration and is serialized as a JSON number by the shared exchange.
Replace the example MID `123456789`, client ID and `replace-subdomain` tenant placeholders before use.
The saved API host is one exact `https://SUBDOMAIN.rest.marketingcloudapis.com` origin and must match the configured `SUBDOMAIN.auth.marketingcloudapis.com` token authority and returned REST instance origin.
No caller selects a business unit or follows a token-response host.
Use separate definitions for separate MIDs, even when one Installed Package can access several business units.

The v2/token response advertises `expires_in:1080` for an actual 20-minute token lifetime, allowing reacquisition before expiry; there is no refresh token in this grant.
Reuse the cached credential rather than requesting a token for every report page.
Installed Package scope changes can take several minutes to affect newly generated tokens.
This integration acts as the Installed Package without a signed-in end-user context, so shared viewers do not gain separate personnel/subscriber authorization checks.
Align the definition audience and selected reporting data extensions with the intended business unit and viewers.
No API integration setup, scope/MID elevation, email send or data mutation is automated.

| Operation | Bound reporting behavior |
| --- | --- |
| `salesforce-marketing-cloud.data-extensions.search` | Required name substring, one page of metadata, no subscriber rows. |
| `salesforce-marketing-cloud.data-extensions.get` | Exact operator-fixed data-extension ID and matching external customer key. |
| `salesforce-marketing-cloud.data-extension-fields.list` | Verifies metadata identity, then returns projected native field definitions. |
| `salesforce-marketing-cloud.data-extension-rows.list` | External-key row endpoint with fixed ID/key, selected columns and optional operator-fixed primary-key filter. |

Every operation binds `restOrigin` to the same saved exact API origin.
Detail/schema/rows additionally bind `dataExtensionId` and `customerKey`; returned identities must match both wherever provided.
Rows require 1-50 explicit operator-selected `fields`; no subscriber/contact fields are returned by default.
The adapter sends `$fields` and also projects native `keys` and `values` locally, since primary-key fields may appear separately.
Extra identifiers, subscriber keys, email addresses and arbitrary fields are omitted unless the operator explicitly selected that field.
Selected numeric integers outside JavaScript’s safe integer range fail with `sfmc-invalid-response`; exact large identifiers must arrive as strings.
Missing selected values are reported as `missingFields` with `partial:true`, rather than becoming null or zero silently.
Native strings remain strings, including decimal and date representations.
No SQL or arbitrary data-extension name/field override is accepted from a viewer.

Search input uses `search`, `page` (1-10000) and `pageSize` (1-500, default 100), mapped to `$search`, `$page`, `$pagesize`.
Row page size is fixed in the binding, 1-500 (default 100); caller input is only the page number.
Native count/page/pageSize determine normalized `nextPage`.
Each row page is a new fixed external-key request; this is not a promise of a stable snapshot across changing data.
The native response's request token, token expiry and navigation links are not exposed or followed.
The token-based endpoint persists original query controls, but an arbitrary caller-provided token would not prove the configured report identity/projection, so this adapter does not accept one.
Native default row order is ascending insertion time; no extra `$orderBy` is requested because Salesforce documents an automatic `$top=100000` side effect on the external-key endpoint.
Filters are fixed operator strings and only primary-key filtering is supported by Salesforce; the adapter does not invent SQL semantics or unsupported filters.

Metadata omits owner/creator/modifier names and unrelated account details.
Field definitions retain name/type/ordinal/length/scale/nullability/key/storage/mask metadata, not defaults or row values.
Every response is bounded to 8 MiB, with at most 1000 schema fields and 500 data/search records per page.
Excessive/mismatched responses fail without truncation.
Safe HTTP 429 Retry-After seconds propagate without automatic replay, and permission failures are not retried as authentication failures.
Transactional send/recipient tracking is not included: it would require separate permissions and projections beyond this data-extension reporting surface.
Tests use synthetic fixtures and make no live business-unit requests.

The API schemas were verified from Salesforce's official reference-page AMF models, including `getDataExtensions`, `getDataExtension`, `getDataExtensionFields` and `getDataByKey`.
Sources: [Installed Package token grant and MID](https://developer.salesforce.com/docs/marketing/marketing-cloud/guide/access-token-s2s.html), [server-to-server behavior](https://developer.salesforce.com/docs/marketing/marketing-cloud/guide/integration-s2s-client-credentials.html), [Data Extensions REST reference](https://developer.salesforce.com/docs/marketing/marketing-cloud/references/mc-custom_objects), [Data Extension Data REST reference](https://developer.salesforce.com/docs/marketing/marketing-cloud/references/mc-custom_object_data), and [read permission mapping](https://developer.salesforce.com/docs/marketing/marketing-cloud/references/mc_rest_rest_permission_scopes/rest-permissions-and-scopes.html).

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
