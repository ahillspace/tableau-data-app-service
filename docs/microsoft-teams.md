# Microsoft Teams reporting and report delivery

The independent `microsoft-teams` package uses Microsoft Graph v1.0 under the exact `https://graph.microsoft.com/v1.0/teams` subtree.
Its `microsoft-teams` preset is delegated reporting, while `microsoft-teams-delivery` requests only delegated `ChannelMessage.Send` plus `offline_access` for report delivery.
Replace `YOUR_TENANT_ID` in both Microsoft identity authority URLs with the intended Entra tenant ID and supply the app's client ID and sealed client secret.
Both presets use authorization code with PKCE S256 and the normal shared refresh-token custody.
Personal Microsoft accounts and national-cloud Graph origins are not supported by these commercial-Graph presets.

Bind `teamId` to one exact team UUID for team/channel inventory.
For channel/message/reply operations, bind both `teamId` and the exact `channelId`, for example `{"teamId":"11111111-1111-4111-8111-111111111111","channelId":"19:ACTUAL_CHANNEL_ID@thread.tacv2"}`.
Do not encode the channel ID in configuration; the adapter encodes that one path segment.
Callers cannot override team/channel IDs, hosts, scopes or authorization headers through operation input.
Thread root and reply IDs remain explicit caller inputs inside that fixed channel.

| Operation | Purpose |
| --- | --- |
| `microsoft-teams.team.get` | Bound team identity, name/description, visibility/archive metadata. |
| `microsoft-teams.channels.list` | One page of channel metadata in the bound team. |
| `microsoft-teams.channel.get` | One exact bound channel. |
| `microsoft-teams.messages.list/get` | Root channel message metadata, without body content. |
| `microsoft-teams.replies.list/get` | Reply metadata for an explicit root message. |
| `microsoft-teams.messages.post-report` | Explicit plain-text root report in the bound channel. |
| `microsoft-teams.replies.post-report` | Explicit plain-text reply under the selected root. |

## Read permissions and paging

Delegated reads use `Team.ReadBasic.All`, `Channel.ReadBasic.All` and `ChannelMessage.Read.All` only for the installed read families.
Remove unused scopes when only team/channel metadata is required; message access can require administrator consent and does not follow from basic channel visibility.
Graph still applies membership, private/shared-channel visibility, tenant policy and the signed-in user's permissions.
Service-admin permissions can expose teams beyond ordinary membership, so use an identity suitable for the intended dashboard audience.
A shared TDAS connection acts as its connected identity for every authorized viewer, not as each viewer's separate Teams membership.

Named read operations also accept an explicitly configured client-credentials definition for approved app-only reporting.
The least-privileged resource-specific permissions differ by family: `TeamSettings.Read.Group`, `ChannelSettings.Read.Group` and `ChannelMessage.Read.Group` use Teams resource-specific consent (RSC).
RSC requires the appropriate Teams app installation/consent for the target resource; adding a TDAS binding does not create that consent.
Broader application read permissions require appropriate Entra administrator consent and should not be added by default.
App-only federated channel-message reads must originate in the channel owner's tenant.
The package does not grant RSC/admin consent, install a Teams app or mint scopes.
No application-permission delivery, migration permission or `Teamwork.Migrate.All` is configured.

Root message and reply lists accept `top` 1-50, default 20, and an optional verified Graph cursor URL returned as `next`.
Keep the same top/thread when continuing.
Cursors can only point to the exact Graph v1.0 team/channel/thread and original query; changed filters/hosts, expanded replies and repeated cursors are rejected.
Equivalent percent-encoding of a channel identifier is accepted without changing the bound identity.
The service does not follow arbitrary URLs or automatically collect every page.
Channel inventory follows native paging without inventing an unsupported page-size parameter and fails above 1000 records in one response.
Channel metadata preserves a null `isFavoriteByDefault` as unknown rather than treating it as false.
All JSON is bounded to 8 MiB.

Arrays remain in Graph's native order.
Root channel-message order depends on the last modification of the entire reply chain, including replies; it is not necessarily root creation order or even a sort of each projected root's timestamp.
Reply order is passed through without an undocumented chronological guarantee.
No `$orderby`, date filter, `$select` on messages or `$expand=replies` is invented.
The root list does not contain the full reply history; use the explicit reply operations and inspect their next links.

Message projections retain native IDs, reply parent, type, lifecycle/deletion/edit dates, importance/locale/etag, channel identity and reaction type/timestamp metadata when available.
They omit message bodies, subjects/summaries, mentions, attachments, hosted content, sender identities/addresses, reaction user identities and arbitrary web URLs.
A deleted marker remains metadata, not a returned body or evidence that the historical content is accessible.

## Explicit report delivery

Install the exact `messages.post-report` or `replies.post-report` binding only when the Data App is authorized to send reports.
Use the separate delegated delivery preset if reading channel messages is unnecessary.
Selecting that binding with explicit text and, for a reply, a root message ID supplies the action input; there is no additional `confirm:true` parameter.
A Data App can display the final text/channel/thread for user approval before invoking the operation.
Neither operation is invoked automatically during report analysis or metadata reads.

Example input is `{"text":"Weekly report: 12 open opportunities."}` or `{"messageId":"1700000000000","text":"Updated report: 3 opportunities closed."}` for a reply.
Text is capped at 4000 characters and 16 KiB UTF-8, must contain non-whitespace content, and is sent as Graph `body.contentType:"text"`.
No HTML, mentions, adaptive cards, attachment URLs, files, recipients, headers, notifications or migration options can be supplied.
Characters such as `<` and `&` remain literal text rather than becoming a generated HTML report.
Graph applies its own message/policy limits and the delegated user's `ChannelMessage.Send` permission.
Microsoft documents ordinary application-permission sends as migration-only; these operations require authorization-code connections and never use that route.

Success requires Graph's HTTP 201 and a valid native message ID; the result contains projected metadata, not the posted text.
If later response validation fails after receiving a valid ID, the error retains the confirmed message identity.
Transport, timeout or malformed-success outcomes can be uncertain, and there is no idempotency guarantee or automatic retry.
Reconcile a potentially sent report before repeating the action, since replay can create another message.
HTTP 429 preserves validated Retry-After seconds without replay; 403 remains a permission error.
Only send reports people will read; Microsoft explicitly prohibits using Teams as a log file.
Tests use synthetic requests/responses and perform no actual sends or tenant reads.

Sources: [team permissions](https://learn.microsoft.com/en-us/graph/api/team-get?view=graph-rest-1.0), [channels](https://learn.microsoft.com/en-us/graph/api/channel-list?view=graph-rest-1.0), [message order/paging](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0), [reply paging](https://learn.microsoft.com/en-us/graph/api/chatmessage-list-replies?view=graph-rest-1.0), [message/reply retrieval](https://learn.microsoft.com/en-us/graph/api/chatmessage-get?view=graph-rest-1.0), [plain-message delivery](https://learn.microsoft.com/en-us/graph/api/channel-post-messages?view=graph-rest-1.0), and [reply delivery constraints](https://learn.microsoft.com/en-us/graph/api/chatmessage-post-replies?view=graph-rest-1.0).
