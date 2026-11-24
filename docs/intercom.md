# Intercom customer and conversation reporting

`intercomProvider` exports eleven opt-in reporting reads from `src/extensions/intercom/operations.ts`.
Templates `intercom`, `intercom-eu` and `intercom-au` use a sealed private-app bearer Access Token for your own Intercom workspace.
Create the private app in the Developer Hub and select only Read and list users and companies and/or Read conversations as required.
Private apps are appropriate for your own team's paid workspace; a public integration accessing other customers' workspaces requires Intercom OAuth and is outside these token presets.
Do not ask other organizations to hand over their private-app Access Tokens.
The token is issued to the installing teammate or the teammate who last regenerated it, and conversation access is limited by that teammate as well as the app's permissions.
No permission is granted or escalated by installing an operation.

Set the installed operation's fixed `region` to `us`, `eu` or `au` to match the definition's authorized origin.
These map to `https://api.intercom.io`, `https://api.eu.intercom.io` and `https://api.au.intercom.io`.
The upstream router enforces the authorized origin; discovery checks authentication compatibility rather than validating regional options against the definition.
Every call pins `Intercom-Version: 2.18`, released November 9, 2026, instead of relying on the app's saved/default version.
The documented regional REST origins are used directly; no Messenger, identity-verification, content download or arbitrary transport endpoint is accepted.

| Operations | Reporting data |
| --- | --- |
| `intercom.contacts.list`, `contacts.get`, `contacts.search` | Contact identities, name/role, ownership, timestamps and unsubscribe state |
| `intercom.companies.list`, `companies.get`, `companies.scroll` | Company identities, plan, industry, size, dates and user/session counts |
| `intercom.contacts.companies`, `companies.contacts` | Contact/company associations |
| `intercom.conversations.list`, `conversations.search`, `conversations.get` | State, priority, assignee/contact identities, timing metrics, ratings and part metadata |

All operation names have the `intercom.` prefix.
The `company_id` path input means the Intercom-generated company ID, distinct from the returned customer-defined `company_id` property.
Contact/company names and external IDs remain business identifiers; Intercom can return HTML-escaped identity text, which is preserved rather than decoded or rendered as HTML.
Projections omit email/phone/WhatsApp/IP/location/avatar data, free-form custom attributes, message titles/bodies, attachments, source URLs, note content, rating remarks and other raw provider fields.
Company monetary spend is omitted because it lacks sufficient unit/currency context for comparable reporting.
Conversation-part projections retain IDs/types/timestamps, not author addresses or content.
API 2.18's `unknown` part type remains available rather than being mislabeled as a comment.

Contact/conversation list and search use opaque `starting_after` cursors with 1-150 results per page, defaulting locally to 50.
Company and contact-company lists use page numbers with 1-60 entries, defaulting to 50.
Native page counters and optional totals survive projection.
Returned pagination URLs are validated against the exact selected origin and resource path, then reduced to numeric page/cursor data; they are never returned or followed as transport destinations.
For cursor operations use `pages.next.starting_after`; for page operations use `pages.next.page`, or compare the documented `page` and `total_pages` counters when the provider omits next links.
Repeat the original filters and page size on continuation.
No short/empty page is automatically interpreted as a complete dataset, and the package performs no hidden pagination or retries.

Company page-number listing stops at the provider's 10,000-company boundary.
`companies.scroll` supports larger inventories with its opaque `scroll_param` instead of pretending page-number listing is complete.
Each Intercom app can have only one scroll open at a time; coordinate consumers outside this package.
A scroll expires after one idle minute, returning HTTP 404; starting a second open scroll returns HTTP 400.
Its `pages` and `total_count` are null, and an empty `data` array marks the end and expiry of the scroll context.
If Intercom reports an internal scroll network failure, restart the scroll and reconcile by company ID because the provider cannot resume at an arbitrary point.
No durable scroll lock, cross-caller state or snapshot isolation is owned by this provider package.

Conversation detail always sends explicit `page` and `per_page` (default 100, maximum 500).
That uses API 2.18's oldest-first part pagination rather than the unpaged response's 500 most recent parts.
Continue through `conversation_parts.pages.next.page`; optional part timestamp bounds deliberately restrict the result.
`conversation_parts.total_count` counts this filtered page, not the whole conversation's history.
`statistics.count_conversation_parts`, when available, is a separate provider reporting metric and must not be substituted for page completeness.
Conversation statistics retain the provider's Unix seconds/duration seconds and office-hours adjustments; no local reinterpretation of SLA or business hours is applied.
Fin/AI metadata depends on the workspace's enabled paid features and permissions and can be absent.

Search operations are POST reads with fixed endpoint, typed field/operator/value groups and native body pagination.
The named subset supports a leaf filter or one AND/OR group with up to 15 leaf filters, and created/updated sorting.
String, integer, boolean and timestamp predicates enforce scalar versus membership-array shape; timestamps use Unix seconds.
Arbitrary custom attributes, message-body/address search, recursive query documents and deeper provider nesting are intentionally omitted.
Search can lag recently created contacts by several minutes and excludes merged-away contacts, including from updated-at results.
A disappeared contact is therefore not evidence of deletion or a complete incremental change feed.
`contacts.get` surfaces HTTP 410 as `intercom-contact-merged` instead of following a canonical Link header silently.
Reconcile canonical identity through an independently authorized lookup; no extra provider request or secret-bearing URL is followed.

Responses are bounded to 8 MiB, validated and projected; malformed results fail closed.
HTTP permission/not-found/product-limit failures retain upstream status through `intercom-http-error` without raw provider body text.
HTTP 429 uses `intercom-rate-limited`, preserving a safe Retry-After seconds hint or deriving a conservative wait from the documented Unix `X-RateLimit-Reset` header when present.
Rate windows are ten seconds and limits depend on app/workspace allocation; a 429 can omit the rate headers entirely.
The package never invents a universal quota or retries a failed request.
No contact/company edits, messages, replies, assignment changes, tags, exports, deletes or other remote mutations are installed.
Development workspaces have separate product/data limits and do not prove paid-workspace feature availability.

Six synthetic tests cover template installation, exact regional versioned requests, typed search bodies, privacy projections, cursor/page/scroll metadata, conversation part paging, merged identities and rate/permission errors.
No live Intercom workspace, credentials or customer conversation was used.
Evidence: [official 2.18 OpenAPI](https://github.com/intercom/Intercom-OpenAPI/blob/885d220eda87380c8ac2e2e1de7a75a543256313/descriptions/2.18/api.intercom.io.yaml), [version changelog](https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis/api-changelog), [regional REST hosts](https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis), [private vs public authentication](https://developers.intercom.com/docs/build-an-integration/learn-more/authentication), [OAuth permissions](https://developers.intercom.com/docs/build-an-integration/learn-more/authentication/setting-up-oauth), [current contacts](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/contacts), [current companies](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/companies), and [rate-limit headers](https://developers.intercom.com/docs/references/preview/rest-api/errors/rate-limiting).
