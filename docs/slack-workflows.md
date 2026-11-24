# Slack workflows from a Data App

The service routes Slack's native HTTP APIs; the Data App owns sequencing, user experience and recovery.
The existing [example](../examples/slack/README.md) keeps its generic native request and live Events controls and adds a three-step file upload.
No Slack credential is required in browser code.

## Upload a file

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
| Interactivity, shortcuts and slash commands | Unsupported by the shipped inbound definition: Slack sends form-encoded payloads while this verifier parses signed JSON. An SSE listener is not an HTTP acknowledgment handler. Use a separately hosted Slack backend for these interactions. |
| `response_url` and incoming webhooks | These URLs carry authority. Do not paste them into this example's generic path or widen a definition to arbitrary returned hosts. The example supplies no callback-URL posting helper or callback secret storage. |
| Socket Mode | Requires a persistent WebSocket connection and app-level token. Native HTTP routing and SSE are not Socket Mode; no Socket Mode client is provided. |

Slack requires an interaction acknowledgment within three seconds; a backend must verify the signature and return the required response itself, then handle any asynchronous work.
See Slack's [interaction handling](https://docs.slack.dev/interactivity/handling-user-interaction/), [modals](https://docs.slack.dev/surfaces/modals/), [Events API](https://docs.slack.dev/apis/events-api/) and [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) documentation.
Generic service Events ingestion does not implement Slack modal submission responses, dynamic options or slash command acknowledgments.
An external backend can own those callbacks and call Slack using its own authorized setup; this repository does not deploy or configure that backend.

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
