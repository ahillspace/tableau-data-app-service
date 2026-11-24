# Slack recipes for Data Apps

Start with the goal below, then use the shared request helpers and the corresponding example.
These examples use the existing browser SDK's `Service.fetch(definitionId, path, RequestInit)` with an authenticated `service` instance.
They call native Slack APIs through the service; they do not put Slack credentials in browser code.
For connection setup, uploads, callbacks, rate limits and recovery, see [Slack workflows](slack-workflows.md).

| Goal | Recipe | Connection and minimum relevant scopes |
| --- | --- | --- |
| Alert a channel and add detail in a thread | [Messages](#alert-and-thread) | Bot, `chat:write`; channel membership normally required. |
| Share a report with a link and summary | [Block Kit](#share-a-report) | Bot, `chat:write`. |
| Publish a snapshot, then revise it | [Canvas](#publish-and-update-a-canvas) | Bot or user, `canvases:write`; access to the canvas. |
| Add and revise a structured record | [Lists](#add-and-update-list-rows) | Bot or user, `lists:write`; access to the List. |
| Search the viewer's accessible messages | [Search](#search-as-the-connected-user) | User, `search:read`; bot tokens cannot call `search.messages`. |
| Pick a channel and inspect activity | [Conversations](#pick-a-channel-read-history-and-inspect-reactions) | Bot or user; `channels:read`, `channels:history`, `reactions:read` for public channels. |
| Resolve a Slack identity | [Users](#look-up-users) | Bot or user, `users:read`; email lookup also needs `users:read.email`. |
| Retrieve file metadata and open the file | [Files](#retrieve-a-file) | Bot or user, `files:read`; access to the file. |
| Attach a resource with Slack's Work Objects schema | [Work Objects](#post-a-work-object) | Configured Work Objects app plus message authorization. |
| Show a chart inside Slack | [Data visualization](#send-a-data-visualization-block) | Bot, `chat:write`; Slack supports the block on messages and Home tabs. |

Scopes apply to the token attached to the selected definition, not to the Tableau session.
A shared bot acts as the installed bot; a personal user connection acts with that connected Slack user's access.
Scopes are not a promise of access to every channel, List, canvas or file.
Add only the scopes needed by your app, complete Slack's consent flow again when required, and select the correct connection explicitly.
The service does not fall back from a personal connection to a shared one.

## Shared request helpers

Copy these helpers once into your Data App alongside its existing `service` instance.
The identifiers below are example definition IDs; replace them with definitions available to the viewer.
A successful HTTP response can still contain a Slack failure, so check both layers.
Do not automatically replay mutations after an interrupted response: Slack might already have applied them.

```ts
const bot = "slack-bot";
const user = "slack-user";

async function slackGet(definitionId, method, parameters = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return slackResult(await service.fetch(definitionId, `/${method}?${query}`, {
    method: "GET",
  }));
}

async function slackPost(definitionId, method, body) {
  return slackResult(await service.fetch(definitionId, `/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function slackResult(response) {
  if (!response.ok) throw new Error(`Slack HTTP ${response.status}`);
  const body = await response.json();
  if (body.ok !== true) throw new Error("Slack rejected the request");
  return body;
}
```

These helpers target the ordinary JSON Web API methods used below, not arbitrary Slack transports.
For a production UI, retain HTTP 429 and `Retry-After` as structured information and offer an explicit retry when appropriate.
Use the SDK's existing fetch cancellation support by passing a `signal` when adapting these helpers to a component lifecycle.

## Alert and thread

Select a real Slack channel ID, then retain the returned channel and timestamp as the identity of the parent message.
Keep timestamps as strings.
[`chat.postMessage`](https://docs.slack.dev/reference/methods/chat.postMessage) uses `thread_ts` to add a reply.

```ts
const alert = await slackPost(bot, "chat.postMessage", {
  channel: "C_REPLACE_WITH_CHANNEL_ID",
  text: "Revenue refresh needs attention: one source is late.",
});
await slackPost(bot, "chat.postMessage", {
  channel: alert.channel,
  thread_ts: alert.ts,
  text: "The snapshot is still available. Next refresh is scheduled for 10:00 UTC.",
});
```

If the reply fails, keep the confirmed parent identity and retry only the reply after reviewing its outcome.
The two calls are not a transaction.
To revise an existing message, use [`chat.update`](https://docs.slack.dev/reference/methods/chat.update) with its `channel`, `ts` and replacement content; the connected principal must be allowed to edit that message.

## Share a report

This sends a plain-text fallback plus Block Kit content and a normal hyperlink, with no interactive callback backend required.
The report URL must already be accessible to its intended readers; posting it does not grant Tableau access.
Follow Slack's [message formatting](https://docs.slack.dev/messaging/formatting-message-text) and [section block](https://docs.slack.dev/reference/block-kit/blocks/section-block) rules when incorporating external text.

```ts
await slackPost(bot, "chat.postMessage", {
  channel: "C_REPLACE_WITH_CHANNEL_ID",
  text: "Weekly revenue report: $42,000. https://reports.example.com/weekly",
  blocks: [
    { type: "header", text: { type: "plain_text", text: "Weekly revenue" } },
    { type: "section", text: {
      type: "mrkdwn", text: "*Revenue:* $42,000\n<https://reports.example.com/weekly|Open the report>",
    } },
  ],
});
```

## Publish and update a canvas

[`canvases.create`](https://docs.slack.dev/reference/methods/canvases.create) returns the canvas identity.
Creation alone does not establish the sharing or channel visibility your product needs; configure access separately using Slack's canvas access methods and the intended audience.
[`canvases.edit`](https://docs.slack.dev/reference/methods/canvases.edit) supports one edit operation per call.
Omitting `section_id` on a `replace` replaces the entire canvas, so use this only for content the app owns.

```ts
const canvas = await slackPost(bot, "canvases.create", {
  title: "Weekly operating snapshot",
  document_content: { type: "markdown", markdown: "# Revenue\nLatest total: $42,000" },
});
await slackPost(bot, "canvases.edit", {
  canvas_id: canvas.canvas_id,
  changes: [{ operation: "replace", document_content: {
    type: "markdown", markdown: "# Revenue\nCorrected total: $43,000",
  } }],
});
```

For an edit within a collaboratively maintained canvas, resolve a section with `canvases.sections.lookup` and target that section instead.

## Add and update List rows

Start with an existing List ID and the actual ID of one of its text columns.
The [Lists create-item contract](https://docs.slack.dev/reference/methods/slackLists.items.create) requires rich text blocks for a text column; a plain `text` property is not accepted as the request field value.
Use the returned `item.id` as `row_id` for [`slackLists.items.update`](https://docs.slack.dev/reference/methods/slackLists.items.update).

```ts
const listId = "F_REPLACE_WITH_LIST_ID";
const columnId = "Col_REPLACE_WITH_TEXT_COLUMN_ID";
const richText = (text) => [{ type: "rich_text", elements: [{
  type: "rich_text_section", elements: [{ type: "text", text }],
}] }];
const created = await slackPost(bot, "slackLists.items.create", {
  list_id: listId,
  initial_fields: [{ column_id: columnId, rich_text: richText("Review revenue variance") }],
});
await slackPost(bot, "slackLists.items.update", {
  list_id: listId,
  cells: [{ row_id: created.item.id, column_id: columnId,
    rich_text: richText("Revenue variance reviewed") }],
});
```

Use `slackLists.items.list` with `lists:read` to read existing rows, and obtain column IDs from the List schema or the saved response when your app created the List.
Other column types have distinct payload formats; do not coerce all fields to text.

## Search as the connected user

[`search.messages`](https://docs.slack.dev/reference/methods/search.messages) requires a user token with `search:read`.
Results follow that Slack user's visibility, not the Tableau site's audience.
The query language belongs to Slack.

```ts
const result = await slackGet(user, "search.messages", {
  query: 'in:revenue "weekly snapshot"', count: 20, page: 1,
});
const matches = result.messages.matches;
// For page-based continuation, increment page while messages.paging says pages remain.
```

This recipe uses documented page pagination.
Do not pass a `conversations.history` cursor into search or assume all methods return the same pagination shape.

## Pick a channel, read history and inspect reactions

A public-channel picker can page [`conversations.list`](https://docs.slack.dev/reference/methods/conversations.list), displaying channel names while saving their IDs.
Private channels and direct messages require their corresponding `groups`, `im` or `mpim` scope families and visibility.

```ts
const firstPage = await slackGet(bot, "conversations.list", {
  types: "public_channel", exclude_archived: true, limit: 100,
});
const nextCursor = firstPage.response_metadata?.next_cursor;
if (nextCursor) {
  const secondPage = await slackGet(bot, "conversations.list", {
    types: "public_channel", exclude_archived: true, limit: 100, cursor: nextCursor,
  });
}
const history = await slackGet(bot, "conversations.history", {
  channel: "C_REPLACE_WITH_PICKED_CHANNEL_ID", limit: 15,
});
if (history.messages.length) {
  const reactions = await slackGet(bot, "reactions.get", {
    channel: "C_REPLACE_WITH_PICKED_CHANNEL_ID", timestamp: history.messages[0].ts, full: true,
  });
}
```

Treat cursors as opaque and URL-encode them; an empty or missing `next_cursor` ends that cursor traversal.
Keep the same method and filtering arguments while advancing a cursor.
A short or empty page alone does not establish completion.
History access also depends on channel membership, retention and Slack's method-specific distribution and rate-limit rules.
See [`conversations.history`](https://docs.slack.dev/reference/methods/conversations.history), [`reactions.get`](https://docs.slack.dev/reference/methods/reactions.get) and [cursor pagination](https://docs.slack.dev/apis/web-api/pagination).

## Look up users

Use [`users.lookupByEmail`](https://docs.slack.dev/reference/methods/users.lookupByEmail) with `users:read.email`, then [`users.info`](https://docs.slack.dev/reference/methods/users.info) with `users:read` for the selected Slack user.
Do not match a Tableau username to a Slack username as an identity assertion.

```ts
const found = await slackGet(bot, "users.lookupByEmail", { email: "person@example.com" });
const details = await slackGet(bot, "users.info", { user: found.user.id });
```

## Retrieve a file

[`files.info`](https://docs.slack.dev/reference/methods/files.info) retrieves metadata, not raw file bytes.
A Data App can display the returned file name and open its Slack permalink for an authorized viewer.

```ts
const result = await slackGet(bot, "files.info", { file: "F_REPLACE_WITH_FILE_ID" });
const fileName = result.file.name;
const slackPermalink = result.file.permalink;
```

Private byte URLs require authorized retrieval and may use a different host from `slack.com/api`.
This recipe supplies no generic download-URL proxy; do not send provider or service credentials directly to a returned URL.
For uploading report bytes, use the existing three-step [upload workflow](slack-workflows.md#upload-a-file).

## Post a Work Object

Slack's [Work Objects implementation](https://docs.slack.dev/messaging/work-objects-implementation) supports entities in `chat.postMessage` metadata after configuring the app's supported entity types.
This creates a static file entity for an already accessible report URL.
The resource system still owns authorization to the report.

```ts
await slackPost(bot, "chat.postMessage", {
  channel: "C_REPLACE_WITH_CHANNEL_ID", text: "Weekly report is available.",
  metadata: { entities: [{
    url: "https://reports.example.com/weekly",
    external_ref: { id: "weekly-report" },
    entity_type: "slack#/entities/file",
    entity_payload: { attributes: { title: { text: "Weekly report" } }, fields: {} },
    is_refreshable: false,
  }] },
});
```

This recipe does not implement unfurl, refresh or flexpane interaction handling.
Those flows require Slack events and, for `entity.presentDetails`, a real interaction `trigger_id`; use the callback boundaries in [Slack workflows](slack-workflows.md#messages-surfaces-and-callbacks).

## Send a data visualization block

Slack's official [data visualization block](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block) supports pie, bar, area and line charts.
It allows at most two such blocks in a message, with a title of at most 50 characters; pie charts accept one to twelve segments.
This sends original app data, not a Tableau image or an interactive Tableau embed.

```ts
await slackPost(bot, "chat.postMessage", {
  channel: "C_REPLACE_WITH_CHANNEL_ID", text: "Revenue by segment: Enterprise 30, SMB 12.",
  blocks: [{ type: "data_visualization", title: "Revenue by segment", chart: {
    type: "pie", segments: [
      { label: "Enterprise", value: 30 }, { label: "SMB", value: 12 },
    ],
  } }],
});
```

## Evidence and execution limits

Method names, transports, scopes and arguments were checked against the generated [Slack reference index](../src/extensions/slack/index-data.json) and the linked official payload documentation.
Examples use the service's existing native `fetch` path and intentionally show prerequisites and placeholders.
They have not been sent to Slack or verified against a live installation's plan, scopes, memberships or rendering.
