# SendGrid email reporting

The `sendgrid` package reads aggregate email statistics and reporting metadata without message content or recipient addresses.
It exposes no sending, suppression changes, contact export, template editing or account administration workflow.

## Setup and authority

Use `sendgrid-api-key` with a static SendGrid API key, sent as `Authorization: Bearer <key>`.
Select only the required read permissions when creating the key; no Mail Send permission is needed by these operations.
Typical reporting permissions include `stats.read`, `categories.read` and, for parent-authorized inventory, `subusers.read`.
Check granted scopes with `sendgrid.scopes.get`; it retrieves scope names, not key material or other keys.
The [API key permissions guide](https://www.twilio.com/docs/sendgrid/api-reference/api-key-permissions) and [scopes endpoint](https://www.twilio.com/docs/sendgrid/api-reference/api-key-permissions/retrieve-a-list-of-scopes-for-which-this-user-has-access) establish permission behavior.
A scope whose name contains read is not a blanket safety guarantee for unrelated APIs; enable only these explicit reporting permissions.

The shipped base is `https://api.sendgrid.com/v3`, with options `{ "region": "global" }` by default.
For EU regional subusers, explicitly save only `https://api.eu.sendgrid.com/v3` and select `eu`.
The endpoint documentation distinguishes global users/subusers from EU regional subusers; the helper does not infer residency from an email domain or redirect.
A region option cannot expand the saved connection's authority.
An optional fixed `onBehalfOf` option sets the documented header for an authorized parent acting for a particular subuser username or `account-id <id>` customer account.
It is configuration rather than a per-query identity switch.
Parent and subuser permissions remain authoritative, and parent global statistics are not an automatic sum of all subusers.
Subuser inventory requires an unimpersonated parent connection and rejects this option before requesting data.

## Workflows

| Operation | GET route under `/v3` | Contract |
| --- | --- | --- |
| `sendgrid.stats.global` | `/stats` | Date-bucketed account email metrics. |
| `sendgrid.stats.categories` | `/categories/stats` | Date-bucketed metrics for 1-10 selected categories. |
| `sendgrid.categories.list` | `/categories` | One page of category names with optional prefix search. |
| `sendgrid.subusers.list` | `/subusers` | One parent-authorized page of ID, username, disabled state and optional region. |
| `sendgrid.scopes.get` | `/scopes` | Scopes of the authenticating API key. |

The [global statistics reference](https://www.twilio.com/docs/sendgrid/api-reference/stats/retrieve-global-email-statistics), [category statistics reference](https://www.twilio.com/docs/sendgrid/api-reference/categories/retrieve-email-statistics-for-categories), [category discovery reference](https://www.twilio.com/docs/sendgrid/api-reference/categories/retrieve-all-categories), and [subuser reference](https://www.twilio.com/docs/sendgrid/api-reference/subusers-api/list-all-subusers) are the official route, host, parameter and envelope sources.

Statistics require explicit valid `start_date` and `end_date` in YYYY-MM-DD form and an ordered range with at most 365 days between bounds.
This avoids the provider's moving default end date of today.
`aggregated_by` is day, week or month and defaults locally to day.
For example, `{ "start_date": "2026-01-01", "end_date": "2026-01-07", "aggregated_by": "day" }` reads a fixed requested reporting window.
Category statistics additionally require `categories`, encoded as repeated query values, with at most ten names.
The helper preserves provider `date`, category `name`/`type` and numeric metric names without shifting time zones, filling missing buckets, recomputing rates or asserting bucket completeness.
Record the requested bounds, aggregation and account context with exported reports; a partial current period can continue changing.
Unique metrics are provider-defined and should not be summed across overlapping categories or periods as if globally distinct.
The [global statistics guide](https://www.twilio.com/docs/sendgrid/ui/analytics-and-reporting/global) explains account context and displayed statistics.
Category statistics have a thirteen-month retention boundary and daily stored-category limits that vary by plan, as documented by the category endpoint.
A successful query does not prove that all historical categories were retained.

Categories and subusers accept limit 1-1000 (default 50) and offset up to 1,000,000 as local bounds.
These local bounds do not claim an undocumented provider maximum.
Subusers can filter exact username and region all/global/eu; `include_region` is always true.
Returned contact emails are stripped, while usernames and category names remain organization-specific potentially sensitive metadata.
A full page returns a candidate `nextOffset`; it does not assert that more records exist or invent a total/cursor.
No pages are fetched automatically, and offset pages over changing resources are not a consistent snapshot.

## Failures, native access and evidence

Output contains `httpStatus`, the projected native `result` and nullable `nextOffset`.
HTTP 429 becomes `sendgrid-rate-limited` with a valid Retry-After hint; other HTTP failures preserve status through safe errors.
Unexpected successful envelopes become `sendgrid-invalid-response`; no provider error body is copied into public error text.
The shared JSON reader enforces an 8 MiB response bound and never retries automatically.
Native requests can access other documented reports under the saved base/credential authority, with their own permission, privacy and schema obligations.
The helper does not claim Email Activity, Event Webhook ingestion, marketing contact export or cross-account rollups.
A configured template establishes transport binding, not live token validity, plan entitlement or data availability.

`test/sendgrid.test.ts` resolves all five operations through the real package registry and validated template using synthetic upstream responses.
It verifies routes, repeated category filters, native date/metric preservation, stripped subuser email, fixed on-behalf-of context, inventory separation, offset continuation, exact EU binding, invalid inputs and safe single-attempt 403/429/malformed failures.
Run `node --test test/sendgrid.test.ts` and `npm run typecheck`.
No live account, API key, email send, private address/content or provider entitlement check was used.
