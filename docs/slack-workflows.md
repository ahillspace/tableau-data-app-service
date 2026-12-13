# Slack workflows from a Data App

The service routes Slack's native HTTP APIs; the Data App owns sequencing, user experience and recovery.
The existing [example](../examples/slack/README.md) keeps its generic native request and live Events controls and adds a three-step file upload.
No Slack credential is required in browser code.

## Upload a file

For CSV, text, PNG or PDF reports up to 2 MiB, bind `slack.files.upload-report` on a Slack bearer definition that allows both `https://slack.com/api` and `https://files.slack.com`.
Authorize the app with `files:write` and give it access to the destination channel.

```ts
const uploaded = await service.capability<{ file_id: string; title?: string }>(
  "workspace-chat", "slack.files.upload-report", {
    filename: "daily.csv",
    content: { encoding: "utf8", data: "Region,Orders\nWest,14\n" },
    channel_id: channelId,
    title: "Daily orders",
  },
);
```

Use `encoding: "base64"` with a base64 string to send a chart or other binary report.
Omit the channel to keep a private file, or pass a channel and `thread_ts` for a thread attachment.
The operation reserves a Slack file, transfers the bytes without the workspace bearer, and finalizes once.
If the transfer or completion cannot be confirmed, the SDK error contains `confirmedResource: { kind: "slack-file", id }`.
Inspect that ID before starting another upload.
The upload ticket stays with the service.
[Slack file sharing](https://docs.slack.dev/messaging/working-with-files/)

### Stream a native upload

Slack's [external upload protocol](https://docs.slack.dev/reference/methods/files.getUploadURLExternal) requires preparing an upload, posting raw bytes to the returned upload URL, and completing the upload.
Use `uploadSlackFile` from [workflows.ts](../examples/slack/workflows.ts) with the existing SDK instance:

```ts
const uploaded = await uploadSlackFile(service, "slack-bot", {
  file: new Blob(["Report contents"], { type: "text/plain" }),
  filename: "report.txt",
  channelId: "C123", // Omit to keep the file private.
});
```

Configure both `https://slack.com/api` and `https://files.slack.com` in the definition; the shipped Slack templates already do so.
The connection needs Slack's [`files:write`](https://docs.slack.dev/reference/scopes/files.write/) scope and access to the selected channel.
The helper calculates byte length, checks HTTP status and Slack's `ok` field, validates the returned upload origin and path, and sends bytes through the service's existing `Tableau-Service-Host` selector.
It accepts only HTTPS `files.slack.com/upload/v1/` destinations without user information or fragments.
It never sends a service bearer or a Slack credential directly from the browser to a supplied URL.
Temporary upload URLs are not included in results or errors.
The helper does not use the retired `files.upload` method or Slack SDK upload wrappers.

`SlackUploadError` identifies `prepare`, `transfer` or `complete` and preserves a confirmed file ID.
A failed completion or interrupted request can have an unknown remote outcome; inspect Slack before starting a fresh upload.
There are no automatic retries, including on rate limits or network failures, and completion is never attempted after a failed byte transfer.
The optional `signal` cancels in-flight requests; closing the page interrupts this browser workflow.
This example does not install a durable Job handler.

## Messages, surfaces and callbacks

| Surface | Practical recipe and boundary |
| --- | --- |
| Messages and Block Kit | Send `chat.postMessage`, `chat.update` or other native methods with JSON through `service.fetch`. Check HTTP status and `ok`; native Slack errors remain native. Blocks render in Slack, not in the Tableau Data App. |
| App Home | Call `views.publish` with a user ID and view JSON. Obtaining a relevant user ID and handling `app_home_opened` are app responsibilities. |
| Modals | `views.open` is routable, but a valid short-lived `trigger_id` must come from a Slack interaction. A Tableau button cannot manufacture one. |
| Events API | Configure the Slack app's Request URL and signing secret as described in the example. The catalog verifies signed JSON and handles URL verification; SSE subscribers receive normalized events. Events are lossy and are not a durable work queue. |
| Slash commands and Block Kit actions | The `slack-commands` and `slack-actions` templates acknowledge signed forms and publish selected fields through Events. |
| Shortcuts and modal lifecycle events | Use `slack-interactivity` for signed callbacks with empty acknowledgments. |
| Option suggestions and modal validation | Use `slack-interactive-reports` for fixed suggestions and bounded validation. Dynamic remote-data suggestions and responses that open another modal require a callback backend. |
| Incoming webhooks | Use the `slack-incoming-webhook` template and its fixed-channel message operation below. |
| Interaction `response_url` | Keep these short-lived callback URLs in the receiving backend. The signed forms projected to viewers exclude them. |
| Socket Mode | Requires a persistent WebSocket connection and app-level token. Native HTTP routing and SSE are not Socket Mode; no Socket Mode client is provided. |

## Send an alert to a fixed channel

Enable incoming webhooks in the Slack app, install a webhook for the selected channel, and create a service definition from `slack-incoming-webhook`.
Set the trusted Tableau site audience and enter the full Slack webhook URL in the definition's write-only credential field.
The definition advertises only the public base `https://hooks.slack.com/services`.
The service seals the private path and applies it to a root POST immediately before dispatch.
Each definition has one destination.

Attach `slack.webhooks.post` with contract major `1` and empty options.
Pass message text for notifications and assistive technology, and optional Block Kit blocks or a known thread timestamp.

```ts
await service.capability("finance-alerts", "slack.webhooks.post", {
  text: "Revenue reconciliation is complete.",
  blocks: [{ type: "section", text: { type: "plain_text", text: "Revenue reconciliation is complete." } }],
});
```

Slack's successful plain-text acknowledgment becomes `{ accepted: true }`.
Incoming webhooks inherit the Slack app identity and installed channel.
Slack does not return a message timestamp from this endpoint.
Use the connected Web API for message management or destinations chosen at call time. [Slack incoming webhook guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)

## Receive a slash command or a Block Kit action

Create a definition from `slack-commands` for a slash command, or `slack-actions` for Block Kit actions.
Enable the service’s Events component, select the trusted Tableau site audience and set the definition’s signing secret to the Slack app's signing secret through operator setup.
These receiving definitions use `authentication.method: none` because the Slack app authenticates each incoming delivery with its signature.
Use a separately connected bot or user definition when the app needs to call Slack.

Set the command's Request URL or the app's Interactivity Request URL to the service's HTTPS `/v1/events/ingest/{definitionId}`.
Configure the command in the Slack app, request the `commands` scope and install it in the target workspace.
A Slack app has one Interactivity Request URL.
Use this action receiver for apps whose interactive callbacks require only an empty acknowledgment.
Use `slack-interactivity` when the same Slack request URL should receive buttons, shortcuts and modal lifecycle events.
Use `slack-interactive-reports` for fixed external-select suggestions and bounded modal validation; dynamic remote-data suggestions need a dedicated callback backend. [Slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands/) [Interaction handling](https://docs.slack.dev/interactivity/handling-user-interaction/)

The service verifies the timestamp and HMAC over the original form bytes, reads the configured fields, and returns an empty HTTP 200 before publishing.
Slack expects that acknowledgment within three seconds.
The service publishes slash command text and command, channel, user, app and workspace identifiers.
For `block_actions`, it publishes the selected actions, identifiers and message timestamp or view ID when present.
The source message, view state, response URL, trigger ID and temporary tokens are excluded from the shipped projections. [Block actions](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload/)

```ts
const subscription = service.events.subscribe(
  ["report-commands", "report-actions"],
  (event) => {
    if (event.type === "slash_command" || event.type === "block_actions") {
      refreshReportSelection(event.account, event.payload);
    }
  },
  { onLoss: () => reloadCurrentReport() },
);
```

Each signed-in subscriber in the definition's Tableau site audience can receive the projected data, including command text or action values.
The Slack user identifier identifies who acted in Slack.
A subscription can miss events while disconnected.
Use these events to update an open app and use a durable backend for work that must run exactly once or while the app is closed.

## Separate Slack APIs and SDKs

Web API access is governed by the token type, scopes, workspace installation, channel membership, Slack plan and method-specific rules.
Routing a method does not establish permission to execute it.
Slack's [Admin API](https://docs.slack.dev/admins/) and [SCIM API](https://docs.slack.dev/admins/scim-api/) have separate entitlement and authentication requirements; neither is implied by a bot or user Web API connection.
Their host/path configuration must be established independently before routing them.
Slack SDKs such as `@slack/web-api` and Bolt are separate clients/frameworks, not service plugins; their token-handling, retry and receiver behavior does not automatically use the service session.
Use the service SDK for this browser app rather than supplying provider secrets to a Slack SDK.
Slack's [Web API SDK](https://docs.slack.dev/tools/node-slack-sdk/web-api/) also implements upload sequencing, but is not used by this helper.

Respect [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits), including HTTP 429 and `Retry-After`, and paginate methods according to their contracts.
Slack applies special `conversations.history` and `conversations.replies` limits to affected commercially distributed non-Marketplace apps; internal customer-built apps and Marketplace apps have different treatment.
Do not assume one universal request rate, unrestricted message history or access to every conversation.
Neither the router nor this helper retries business requests.

## Local executable evidence

`node --test test/slack-workflows.test.ts` checks the ordered three-request workflow, UTF-8 byte length, upload host selection, raw body, completion identity, hostile returned destinations and stopping without retries at each failure phase.
The tests mock the native transport and establish helper behavior, not a live Slack installation's scopes, memberships or upload acceptance.
Existing `test/slack.test.ts` covers catalog token mapping, file-host routing and signed Events verification.
No live Slack calls, deployment or credentials are needed for these tests.


## Receive shortcuts and modal lifecycle events

Create a definition from `slack-interactivity`, set its signing secret and audience, then configure Slack's Interactivity Request URL to use that definition's ingest path.
This single endpoint acknowledges signed `block_actions`, `shortcut`, `message_action`, `view_submission` and `view_closed` callbacks with an empty HTTP 200.
An empty acknowledgement closes a submitted modal.
Enable close notifications when opening a view if the app needs a `view_closed` event.
Use the emitted event to refresh a Data App, record a submission identifier, or correlate the selected channel, message, view or action with an existing report.

The default projection includes the first action ID and block ID, shortcut or view callback ID, user and workspace IDs, and message/view identifiers when available.
A view-closed event can also carry `cleared: false` or `true`.
The projection excludes the source message, modal state, action values, private metadata, trigger IDs and response URLs.
An operator can explicitly map a known modal field from `view.state.values` into a named event field when its value is appropriate for every viewer of that definition.
Use `slack-actions` when a dedicated Block Kit receiver should include the selected actions.
Use [interactive reports](slack-block-kit.md) for immediate fixed menu suggestions and bounded modal field validation.
Opening another modal using a trigger or returning dynamic remote-data suggestions still requires a dedicated callback backend.
[Slack shortcuts payloads](https://docs.slack.dev/reference/interaction-payloads/shortcuts-interaction-payload/) and [view submissions and close notifications](https://docs.slack.dev/reference/interaction-payloads/view-interactions-payload/).

## Export a Slack List with a matching job handle

Install `slack.slack-lists.download.start` and `slack.slack-lists.download.get` on a compatible bearer definition allowing only `https://slack.com/api` for these steps.
Grant `lists:read` explicitly for the bot/user connection; Lists require a paid Slack plan.
The [start reference](https://docs.slack.dev/reference/methods/slackLists.download.start/) publishes Tier 2, while the [get reference](https://docs.slack.dev/reference/methods/slackLists.download.get/) publishes Tier 4.
These are provider tiers, not an unlimited-throughput guarantee or a promise that a job will finish in a fixed time.

```ts
const started = await service.capability<{
  handle: {
    list_id: string; job_id: string; format: "csv" | "json";
    include_archived: boolean; include_threads: boolean; include_attachments: boolean;
  };
}>("workspace-chat", "slack.slack-lists.download.start", {
  list_id: listId,
  format: "json",
  include_archived: false,
  include_threads: true,
  include_attachments: true,
});

const exported = await service.capability<{
  handle: typeof started.handle; status: string; ready: boolean; download_url?: string;
}>("workspace-chat", "slack.slack-lists.download.get", { handle: started.handle });
```

Keep the entire returned handle and pass it unchanged to get.
It contains the confirmed job ID and all format/inclusion choices, with explicit defaults, so a caller cannot accidentally override a flag beside the handle.
The public handle is not an authenticated or tamper-proof token; Slack remains responsible for validating the job and matching request parameters.
CSV is the default and rejects enabled thread/attachment flags; those flags are supported only for JSON exports.
JSON is the documented complete hierarchical format, and enabling attachment metadata can include access paths inside the exported artifact.
The package never downloads or parses that artifact.

`status` remains Slack's native string, including future statuses; `ready` is true only for documented `COMPLETED` with a valid HTTPS download URL.
Other statuses remain visible with `ready: false`, and a completed response lacking a usable URL fails rather than pretending an artifact is available.
Get returns `download_url` only as untrusted provider metadata.
Slack's published example uses `files.com`, which does not establish a real Slack-owned download destination or its authentication requirements.
No request follows that URL, no bearer is forwarded to it, and no additional host is added to the definition.
Independently verify a real destination, literal path and authentication protocol before implementing a downloader; this guide supplies no generic authenticated URL proxy.
Treat returned export links as potentially sensitive access data and avoid indiscriminate logging.

Each step makes exactly one Web API request with no automatic polling, wait or replay.
On later get failures, `confirmedResource: { kind: "slack-list-export", id: jobId }` preserves the known job ID, including on HTTP429 with a validated Retry-After.
A start response that includes a usable job ID preserves it even when another part of the response reports failure.
If start times out before a handle is confirmed, the outcome may be unknown; do not automatically start another export.
The Data App owns pacing, persisted handles, status presentation and recovery.

## Add or update a remote report reference

Install `slack.files.remote.add` and/or `slack.files.remote.update` on the fixed Web API bearer definition, explicitly authorize `remote_files:write`, and configure the bot connection as required by Slack.
Remote files exist across the workspace or Enterprise organisation; they are not individual-user file uploads.
These adapters require operator options that constrain report destinations and IDs:

```json
{
  "allowedOrigins": ["https://reports.example.com"],
  "externalIdPrefix": "report:"
}
```

`external_url` is payload data, never an outbound transport destination.
Only HTTPS URLs without embedded username/password and with an exact allowed origin are accepted.
No remote report URL is fetched or receives Slack credentials.
The external ID must use the configured prefix.
The required explicit external ID, URL and title select the report; update changes that selected report's metadata and cannot rename its external ID or Slack file ID.
Callers cannot substitute a `file`, token, host or header.

```ts
const reference = await service.capability<{
  ok: true; file: { id: string; external_id: string; title?: string; has_rich_preview?: boolean };
}>("workspace-chat", "slack.files.remote.add", {
  external_id: "report:monthly-revenue",
  external_url: "https://reports.example.com/monthly-revenue",
  title: "Monthly revenue",
  search_text: "Monthly revenue by region, plan and sales channel",
});
```

[Remote add](https://docs.slack.dev/reference/methods/files.remote.add/) is an upsert: adding an existing external ID can update its existing reference.
Neither add nor [update](https://docs.slack.dev/reference/methods/files.remote.update/) shares to a channel or sends a message.
Sharing the registered reference requires `remote_files:share` on the connection.
Authorize that scope, then call Slack's native [files.remote.share](https://docs.slack.dev/reference/methods/files.remote.share/) method through `service.fetch`.
Send a GET to `/files.remote.share` with the returned `reference.file.id` in the `file` query parameter and the intended comma-separated channel IDs in `channels`.
Check both the HTTP status and Slack's JSON `ok` result before treating sharing as complete.
Both methods publish Tier 2 limits and can fail for token type, scope, membership or provider processing constraints; no scopes are added automatically.

Optional `search_text` is encoded as an uploaded UTF8 text file in `indexable_file_contents`, bounded to 64 KiB of actual UTF8 bytes.
Optional `preview_image` accepts `{ "encoding": "base64", "data": "..." }` for a PNG up to 1 MiB decoded, with dimensions from Slack's documented minimum 800 by 400 through the local maximum 4096 by 4096.
JPEG and other formats are outside this adapter's bounded preview contract even where the provider accepts them natively.
The adapter sends multipart file parts directly to the same fixed `files.remote.add` or `files.remote.update` endpoint; it does not allocate an external upload URL or fetch an image URL.
Without either file part it sends ordinary documented form fields.
Local bounds are not Slack plan allowances or provider maximum-file-size claims.

Slack processes preview images asynchronously and can return `has_rich_preview: false` after a successful call.
The result retains the provider's optional preview flags without claiming preview processing or sharing has completed.
It returns only the confirmed Slack file ID/external ID and selected title/mode/preview metadata, omitting `url_private`, external URLs, thumbnails, shares and arbitrary response fields.
If the file ID is confirmed but the rest of the response is unusable, the error preserves `confirmedResource: { kind: "slack-file", id }`.
No failure automatically replays add/update; inspect the known ID or existing external reference before deciding on recovery.
