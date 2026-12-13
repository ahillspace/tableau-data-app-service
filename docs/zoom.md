# Zoom reporting

`zoomProvider` supplies four read-only operations at the fixed `https://api.zoom.us/v2` destination.
Choose `zoom-oauth` for personal meeting/recording reporting or the separate `zoom-admin-oauth` for account report permission.
Register a confidential General App with Zoom user authorization, configure the TDAS redirect URI and client ID, and enter the client secret through the sealed credential configuration.
The presets use authorization code and refresh token grants with HTTP Basic client authentication, not the account-credentials Server-to-Server OAuth grant.
PKCE is disabled for these confidential presets; Zoom's separate public-client PKCE identity is not configured here.
Zoom documents one-hour access tokens and rotating refresh tokens with a 90-day expiry; TDAS uses the returned expiry and latest refresh token.
Scopes do not override account role, host ownership, plan or Marketplace approval requirements.

- `zoom.past.instances`: input numeric meeting ID, return ended occurrence UUIDs and start times, locally bounded to 1,000 instances without invented pagination.
- `zoom.past.participants`: input one raw occurrence UUID and `page_size`/`next_page_token`, return attendance IDs, join/leave times and duration.
- `zoom.recordings.list`: operator-bound `userId` defaults to `me`; input date window and paging, return recording/file metadata.
- `zoom.reports.meetings`: explicit operator-bound `userId`; input date window and paging, return account meeting usage metadata.

The user preset requests `meeting:read:list_past_instances`, `meeting:read:list_past_participants`, and `cloud_recording:read:list_user_recordings`.
The admin preset requests `report:read:user:admin` for the account user’s meeting report.
The latter requires Pro or higher and report/admin authority; ordinary user authorization is not an account-wide reporting grant.
For other account users' recordings or past meetings, an operator must deliberately configure the documented `:admin` scope variants and obtain matching authority rather than assuming the user preset grants it.
Past instances/participants are limited by Zoom's 15-month retention, and participants require Pro or higher.
Meeting reports cover one month within the past six months and generally require at least two unique participants.
The helper restricts both date-based reports to one calendar month and at most 31 inclusive days; provider retention remains enforced upstream.

Supply an unencoded UUID from the instance report, not a reusable numeric meeting ID, when selecting an attendance occurrence.
The participant input rejects reusable 9-11-digit meeting numbers before sending because Zoom otherwise selects the latest instance.
The participant endpoint's current reference requires double encoding UUIDs containing any slash; the helper performs that encoding exactly once from raw input.
Opaque next-page tokens expire after 15 minutes and are returned for explicit subsequent requests, without automatic traversal or retries.
Page size is locally bounded to 300 and responses exceeding the requested size fail.
Durations can initially be zero while Zoom processes attendance; no success is fabricated or retried automatically.
Names, emails, IP addresses, recording passwords, tokens, playback/download URLs and transcripts are omitted from named output.
The same definition audience can call Zoom’s native v2 API with the connected user’s granted scopes and account role.
Choose the personal or admin preset and definition audience according to who may use the full grant.
HTTP errors and 429 retry hints use the bounded shared HTTP reader, with no raw upstream error body in diagnostics.

Sources: [Meetings API routes, schemas, scopes and prerequisites](https://developers.zoom.us/docs/api/meetings/), [OAuth authorization and refresh](https://developers.zoom.us/docs/integrations/oauth/), [PKCE's separate public client identity](https://developers.zoom.us/docs/integrations/PKCE/), and [UUID encoding](https://developers.zoom.us/docs/api/using-zoom-apis/).
Synthetic wire/projection/failure coverage is in `test/zoom.test.ts`.
No live Zoom account, meeting, recording or token was accessed.
