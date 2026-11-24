# Google Workspace Admin Reports

`googleWorkspaceReportsProvider` supplies two privacy-conscious Reports API reads through the separate `google-workspace-reports` preset.
Register a Google OAuth client with the TDAS redirect URI, enable the Admin SDK Reports API, configure the client ID and enter its client secret through sealed connection configuration.
The preset uses the existing authorization-code/S256 PKCE Google flow and offline refresh handling, with `admin.reports.usage.readonly` and `admin.reports.audit.readonly` scopes.
A Workspace administrator with the appropriate reporting privileges must authorize it; ordinary consumer Google consent or a Cloud project service account does not grant domain-wide Reports access.
External OAuth apps may need Google's scope verification and Workspace app-access approval.
No service-account domain-wide delegation or administrator impersonation is silently configured by this preset.

Bind an exact Google Workspace `customerId` beginning with `C` in operator options.
The `my_customer` alias is not accepted by these helpers, so the selected domain remains reviewable.
The template confines native routes to customer usage dates and all-user application activity paths, excluding per-user usage exports and general Admin SDK administration.
Named operations perform GET only; native method/audience permissions remain independent and should also restrict this connection to the intended read surface.

`google-workspace-reports.customer.usage` reads one report date with an explicit operator parameter allowlist.
The supported subset contains account user count, suspended-user count and 1/7/30-day login counts from the documented customer-level account parameters.
Google can ignore invalid parameters or return all parameters when none are supplied, so the helper always sends a nonempty known parameter list and filters the output to that list again.
It never requests authorized-app message payloads or user usage/profile records.
Native int64 values remain decimal strings without JavaScript integer rounding; missing metrics stay absent rather than zero.
The report date and daily login counts use fixed UTC-8 Pacific Standard Time as documented by Reports, not UTC midnight or a daylight-saving-aware local date.
Rolling 7/30-day login counts overlap and must not be summed across adjacent days.

`google-workspace-reports.activities.list` reads all-user activity metadata for one operator-fixed application and `eventName`, defaulting to `login` / `login_success`.
The supported application subset is login, admin, drive and token; event names must come from that application's official event reference and remain enforced upstream.
Input is only a bounded start/end range of at most seven days, `maxResults` 1-100 and an optional page token.
The helper does not accept caller-defined users, applications, event names or filter expressions.
Output contains event time, native unique qualifier, customer/application identity and event name/type only.
Actor email/profile/key, IP address, resource details and all event parameters are omitted.
This is a filtered event page, not a unique-user count, security verdict or full organization audit export.

Both reads return one page with the native `nextPageToken`; subsequent calls are explicit and no token is followed automatically.
Customer usage has no documented page-size control in the current discovery method, so the helper uses a local 100-report ceiling rather than inventing `maxResults` for that endpoint.
Provider warning messages/data are omitted, while safe warning codes and `outcome: partial` prevents delayed/incomplete usage from appearing final.
Repeated tokens, mismatched customers/dates/apps and malformed pages fail explicitly.
HTTP and quota/429 failures use the bounded shared reader without replay.

Usage and audit retention, freshness and available event types vary by Workspace edition/application.
Reports can lag by hours or days, and a successful empty page is not proof that no users were active or that no security events occurred.
Use Google's current retention/lag table when choosing report dates and allow for late updates; this package does not poll until data appears.

Sources: [Reports API reference](https://developers.google.com/workspace/admin/reports/reference/rest), [current discovery schema and OAuth scopes](https://admin.googleapis.com/$discovery/rest?version=reports_v1), [customer usage semantics](https://developers.google.com/workspace/admin/reports/v1/guides/manage-usage-customers), [numeric account parameters](https://developers.google.com/workspace/admin/reports/v1/appendix/usage/customer/accounts), [fixed login event/filter example](https://developers.google.com/workspace/admin/reports/v1/guides/manage-audit-login), and [retention/lag](https://knowledge.workspace.google.com/admin/reports/data-retention-and-lag-times).
Synthetic wire, precision, warning, privacy and scope/preset checks are in `test/google-workspace-reports.test.ts`.
No live administrator account, domain, token exchange or private report was accessed.
