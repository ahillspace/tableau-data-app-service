# YouTube channel and content-owner reporting

`youtubeProvider` exports five named reads with the `youtube-oauth` template.
Enable YouTube Data API v3 and YouTube Analytics API v2 in the OAuth client's Google Cloud project.
Configure a confidential web client and service callback, then use the existing Connect consent flow with offline refresh and S256 PKCE.
The template requests only `youtube.readonly` and `yt-analytics.readonly`; it does not request monetary, management or channel-audit scopes.
Google consent-screen verification and production quota requirements still apply.
This package ships only user OAuth authorization.
Current Analytics authorization guidance also describes service accounts for specifically provisioned content-owner requests; that separate CMS automation path is not configured or tested here.
See [Analytics authorization](https://developers.google.com/youtube/reporting/guides/authorization?hl=en) and [Google web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server).

The exact trusted bases are `https://youtube.googleapis.com/youtube/v3` and `https://youtubeanalytics.googleapis.com/v2`, as advertised by their public [Data discovery](https://youtube.googleapis.com/$discovery/rest?version=v3) and [Analytics discovery](https://youtubeanalytics.googleapis.com/$discovery/rest?version=v2) documents.
Bearer tokens and refresh credentials stay in the connection engine.
No additional version header or API key is placed in public operation options.

Bind `channelIds` explicitly in operation settings before enabling channel-specific reads.
The default empty allowlist permits authenticated discovery only.
Bind `contentOwnerId` separately to enable CMS partner discovery and owner reporting.
That setting selects authority already granted to the authenticated CMS user; it grants no new channel ownership or partner access.
Inputs cannot supply a different content owner or arbitrary filters.

| Operation | Contract |
| --- | --- |
| `youtube.channels.mine` | Discover the authenticated user's channels, one page |
| `youtube.channels.get` | Read one allowlisted channel |
| `youtube.channels.managed` | Discover channels managed by the fixed CMS content owner |
| `youtube.analytics.channel-daily` | Daily activity for one allowlisted channel owned by the consenting user |
| `youtube.analytics.owner-daily` | Daily activity with a required allowlisted channel filter under the fixed content owner |

Channel reads project ID, title, publication timestamp, channel statistics and uploads-playlist ID.
They omit descriptions, contacts, audit data, branding and subscriber identities.
Discovery returns at most 50 channels and preserves opaque `nextPageToken`, `prevPageToken` and pageInfo when present.
Pass the next token with unchanged discovery settings; no automatic continuation occurs.
Channel statistics use integer strings, and YouTube's subscriber counts can be hidden or rounded.
See [channels.list](https://developers.google.com/youtube/v3/docs/channels/list).

Daily reports accept inclusive `startDate`/`endDate`, restricted locally to 366 days, and request fixed metrics: views, estimated minutes watched, average view duration, likes, comments, shares, subscribers gained and subscribers lost.
They use `dimensions=day` and ascending day order; owner reports always include the required `channel==ID` filter.
The report tables explicitly support these combinations in [channel reports](https://developers.google.com/youtube/analytics/channel_reports) and [content-owner reports](https://developers.google.com/youtube/analytics/content_owner_reports).
Content-owner reporting is restricted to eligible YouTube content partners with the corresponding CMS access.
No cross-channel aggregate is silently substituted for a missing binding.

Responses preserve ordered column headers and numeric row cells instead of flattening dimensions into misleading labels.
Header order and cell width/types are verified against the requested contract.
An omitted rows array becomes an empty report; it does not establish that activity was zero or that all recent days are complete.
YouTube may omit recent days and return data only through the last day for which all requested metrics are available.
See [reports.query](https://developers.google.com/youtube/analytics/reference/reports/query).

Analytics paging uses one-based `startIndex` and `maxResults` (local maximum 1,000, default 366).
`nextStartIndex` is only a candidate when the returned page fills the requested size; it is not a provider total or a guarantee that more rows exist.
The next request must preserve channel, dates and all other report settings.
No demographic, monetary, individual-viewer, comments-content or user-profile report is included.
YouTube's definitions of views and engaged views, reporting delay and privacy thresholds remain provider semantics.

HTTP, quota, malformed-report and API error envelopes fail explicitly through bounded errors without exposing raw provider messages or retrying.
The shared reader caps JSON at 8 MiB.
Native reads at the two fixed bases remain available under the granted scopes and service policy for other documented Data/Analytics resources.
Bulk Reporting API downloads use a separate service and are outside this template.

`test/youtube.test.ts` contains eight synthetic registered-template tests covering both origins, fixed owner/channel filters, metadata projection, column alignment, empty reports, candidate paging, errors and bounds.
No actual YouTube tenant, OAuth exchange, channel ownership or CMS entitlement was exercised.
