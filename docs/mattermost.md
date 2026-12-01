# Mattermost channel reports

`mattermostProvider` provides `mattermost.channel.get`, `mattermost.posts.list` and `mattermost.report.send` for REST API v4.
Use the shared `mattermost` preset with a sealed bot account access token in the existing Bearer placement.
Do not put a token in public options, URLs or request text.
An enabled personal access token can support reads with its user's permissions; this delivery profile uses a bot because the current documented silent-post option is restricted to integration senders.
Administrators must enable the relevant account/token features and grant the bot membership and permissions in the intended channel.
No login/password exchange, OAuth acquisition or token renewal is performed by this package.

Replace the preset's reserved `https://tenant.invalid/api/v4` base with one exact deployment API base.
Bind `server` to the matching HTTPS origin without a trailing slash, plus fixed `teamId` and `channelId` identifiers.
The current profile supports root-mounted deployments; deployments under a URL subpath require a separate verified profile rather than guessing or broadening origins.
Any regional or self-hosted hostname is operator-selected and must match the saved credential destination; app input cannot choose a host or channel.
Private network deployments require the service's explicit private-host policy and network controls, not weakening this preset's `privateHosts:false` setting silently.
The same definition audience can call the server’s native v4 API for channels and actions available to the bot, including writes if granted.
Limit the bot’s memberships and role permissions and select sites trusted with its access.

Every named call first reads the selected channel and verifies its team ID, nondeleted state and open/private team-channel type.
Direct/group messages and channels from another team fail the binding check.
Channel metadata projects IDs, type/name, display name, lifecycle times and available message count, omitting header, purpose and arbitrary properties.
`read_channel` permission is required for channel and post reads; `create_post` is additionally required for report delivery.
No global user/team/channel searches or content from other channels are fetched.
The server still returns selected-channel post bodies upstream; this helper discards message text, user identities, properties, files and embeds before returning metadata to the app.

`posts.list` accepts zero-based `page` and `per_page` from 1 to this package's conservative ceiling of 100, with default 50.
It reads one page and preserves the provider's ordered post IDs while projecting IDs/channel/root ID, epoch-millisecond lifecycle timestamps, type and pinned state.
A full page yields the next page number as a candidate, not proof that another page exists; a shorter page ends this traversal.
Concurrent inserts/deletions can shift offset pages, and server retention/plan limits can truncate history.
This is not a complete audit ledger or a transactionally consistent channel total.
The package deliberately omits `since`, whose documented behavior can return nonconsecutive modified posts and is incompatible with ordinary page controls.
Missing ordered posts, oversized pages and cross-channel rows fail explicitly.

For an explicitly requested report, enable `allowDelivery` and call `report.send` with `text` up to 2,000 characters.
The helper sends only `channel_id` and `message` to `POST /posts?silent=true&set_online=false`; it does not attach files, props, actions or a reply root.
The current upstream API documents `silent=true` for bot accounts, OAuth apps, incoming webhooks and plugins: it suppresses desktop/push/email notifications and unread/mention increments while retaining the visible post and WebSocket delivery.
Use a server release supporting that parameter; this package cannot prove an older server honors an unknown parameter and does not fall back to a normal post after a 403.
The text schema also rejects every `@` character, including email addresses, because there is no Discord-style allowed-mentions list here.
That deliberately conservative rule prevents ordinary user, channel-wide and group mention syntax from being submitted.
Mattermost still renders supported Markdown; this is plain message content rather than a rich-message builder.
Do not use this workflow to promise urgent notification or bypass recipient preferences.
Only confirmed post metadata is returned, never report text or user identity.

Bounded shared HTTP errors preserve 429/Retry-After when available, without automatic retries.
Creation is not replay-safe: a timeout, disconnect or malformed response can follow a successful post, and repeated delivery may duplicate the report.
No real message was sent and no live server/version compatibility was exercised.
Incoming webhook URLs have separate override/secret semantics and are not shipped as a compatible substitute for this Bearer profile.

Sources: [API authentication](https://docs.mattermost.com/api/reference/mattermost-api), [channel reads](https://docs.mattermost.com/api/reference/get-channel), [channel posts and paging caveats](https://docs.mattermost.com/api/reference/get-posts-for-channel), [post creation and permissions](https://docs.mattermost.com/api/reference/create-post), and [official current post schema including silent integration delivery](https://github.com/mattermost/mattermost/blob/master/api/v4/source/posts.yaml).
Synthetic fixtures in `test/mattermost.test.ts` cover channel/team binding, ordered paging, privacy projection, exact-origin validation, sealed preset validation, delivery opt-in, mention rejection and failure responses.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
