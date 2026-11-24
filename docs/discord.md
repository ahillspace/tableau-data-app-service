# Discord channel reports

`discordProvider` provides `discord.channel.get`, `discord.messages.list` and `discord.report.send` on API v10.
Use the shared `discord` preset with a sealed bot token from the application's Bot settings; its Authorization header prefix is `Bot `, so enter only the token.
OAuth user bearer tokens and ordinary user account tokens are not interchangeable with this bot profile.
Install the bot into the intended guild using Discord's supported bot authorization flow and give it only the selected channel permissions.
No token acquisition or Gateway session is implemented here.

Bind one `guildId` and `channelId` as string snowflakes, and leave `allowDelivery: false` for reporting-only use.
The exact base is `https://discord.com/api/v10/channels`.
Every named call first reads that channel and verifies its guild and text-channel type before listing or sending.
Direct messages, threads, forum posts and other channel types fail this profile's boundary checks.
The options cannot select an arbitrary host or another channel at runtime.
Native connection access is independent authority; restrict paths/audiences and the bot's actual permissions as well as these named bindings.

Channel reads require `VIEW_CHANNEL`; message history additionally requires `READ_MESSAGE_HISTORY`.
Missing read-history permission can produce an empty message list, so an empty page is not proof that the channel has no activity.
Message content is affected by Discord's privileged MESSAGE_CONTENT intent, including HTTP responses, but this package deliberately discards content, authors, attachments, embeds, mentions and references.
It returns only message IDs, channel IDs, timestamps, type, pinned state and flags.
It does not enumerate guild members or require member/presence intents or subscribe to Gateway events.
Channel topic/permission overwrites are omitted.

`messages.list` accepts `limit` from 1 to 100 and optional opaque string `before` message ID.
The returned `before` is the lowest ID on the page and can be supplied to fetch older messages; null means this request returned no messages.
Pages are fetched once and are not a snapshot or an exhaustive total.

To deliver an explicitly requested report, enable `allowDelivery` on a separately authorized binding and call `report.send` with `text` up to 2,000 characters.
The bot needs `SEND_MESSAGES` as well as the preflight channel-read permission.
The JSON request contains only content, `tts:false`, empty allowed-mention lists with `parse:[]` and `replied_user:false`, and SUPPRESS_EMBEDS/SUPPRESS_NOTIFICATIONS flags.
It does not attach files, send components, reply to another user or allow caller-supplied mention policies.
Discord still renders supported Markdown; this is plain content delivery rather than a rich-message builder.
Push/desktop notifications are suppressed; users can still see a badge.
The response projects only confirmed message metadata, never echoes report text or identities.
No blind retries, deduplication guarantee or automatic sending is provided; after a timeout or malformed response, delivery may have occurred and must not be assumed safe to replay.
Shared bounded HTTP failures preserve HTTP 429 and available Retry-After; Discord's body-only retry_after/global rate hints are not interpreted or automatically replayed.

Sources: [authentication, string snowflakes and API versions](https://docs.discord.com/developers/reference), [channel types and reads](https://docs.discord.com/developers/resources/channel), [message paging, create-message limits, allowed mentions, intent restrictions and flags](https://docs.discord.com/developers/resources/message), [permissions](https://docs.discord.com/developers/topics/permissions), and [rate limits](https://docs.discord.com/developers/topics/rate-limits).
Synthetic coverage in `test/discord.test.ts` checks destination preflight, projection, bounded pagination, error handling, delivery opt-in and mention suppression.
No Discord account or channel was contacted and no real report was sent.
Incoming webhooks and interaction response tokens use distinct credential/destination semantics and are not included in this bot preset.
