# Cisco Webex reporting

`webexProvider` exposes three read-only reports at the fixed commercial REST base `https://webexapis.com/v1`.
Use the `webex-oauth` preset for a personal Webex Integration with a registered TDAS redirect URI, client ID and sealed client secret.
Authorization uses `https://webexapis.com/v1/authorize`; code exchange and refresh use form-encoded `client_secret_post` at `/v1/access_token`.
The preset follows the confidential Integration flow without PKCE or OpenID identity scopes.
Returned access expiry and replacement refresh tokens are used rather than assuming a fixed lifetime.
This is user authorization, not an organization-wide Service App grant, bot-token preset or Webex for Government integration.

- `webex.rooms.list`: list spaces the user belongs to; optional operator-bound `teamId`, caller-selected direct/group type, and metadata only.
- `webex.meetings.list`: list meeting-series, scheduled-meeting or meeting-instance metadata in a caller-selected ordered window of at most 31 days; defaults to meeting instances, with an optional state filter.
- `webex.participants.list`: list one operator-bound `meetingId`'s attendance IDs, roles, state and join/leave times.

The preset requests `spark:rooms_read`, `meeting:schedules_read`, and `meeting:participants_read`.
Attendance requires the authenticated user to be the meeting host; administrator access requires the separate documented `meeting:admin_participants_read` scope and role, which this preset does not request.
A series ID selects the last instance; a specific instance ID is necessary for reproducible attendance reports.
An in-progress meeting yields real-time participants, while an ended meeting yields participants who joined.
Attendance is not expanded into email, display name, devices, call quality or content.
Meetings omit passwords, host keys, join links, dial-in credentials, host identities and agenda bodies.
Room titles can identify another person for direct spaces; choose `type: "group"` where appropriate.
Native definition routing has its own authority and can expose broader provider data; named projections do not replace native permissions or site audience controls.

Every call returns one page, locally capped at 100 rows.
Supply returned `nextPage` with the same filters and page size to request another page explicitly.
Continuation requires the exact commercial origin and resource path, unchanged report filters and operator binding, and only documented `before`/`after` cursor additions.
Credentials, fragments, duplicate query parameters, changed filters and external destinations are rejected before checkout requests.
The helper never follows a link automatically and never forwards credentials to another host.
Provider links using a pagination mechanism beyond this documented subset fail explicitly rather than silently truncating a report.
The Link parser accepts quoted or unquoted next relations, relation lists and reordered attributes, including quoted punctuation.
Malformed headers, multiple next links and next links with an unsupported anchor context fail explicitly.
A Link header can legitimately lead to an empty page, so an empty items array alone does not establish completion.
Room `lastactivity` sorting has documented anomalies above 3,000 spaces; this package leaves provider default sorting and makes no complete-inventory guarantee from a single page.
HTTP failures and 429 hints use the shared bounded JSON reader without replay; no provider error body is returned in diagnostics.

Sources: [REST pagination](https://developer.webex.com/meeting/docs/basics), [Integration OAuth](https://developer.webex.com/create/docs/authentication), [integration scopes](https://developer.webex.com/meeting/docs/integration-scopes), [meeting permissions](https://developer.webex.com/meeting/docs/meetings), [rooms list](https://developer.webex.com/messaging/docs/api/v1/rooms/list-rooms), [meetings list](https://developer.webex.com/meeting/docs/api/v1/meetings/list-meetings), and [participant list](https://developer.webex.com/meeting/docs/api/v1/meeting-participants/list-meeting-participants).
Endpoint filters and projected properties were checked against the official OpenAPI operation schemas embedded in those reference pages.
Synthetic tests in `test/webex.test.ts` verify actual preset validation/registry readiness, safe paging, metadata projection and failures.
No Webex account or meeting was accessed, and consent or live refresh was not tested.
