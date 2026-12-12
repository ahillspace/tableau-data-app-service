# Slack capability index

When an installation opts in with `TOOLS_HTML_ENABLED=true`, open `/v1/tools/providers/slack.html` and click **Sign in with Tableau** to browse the searchable index.
Authenticated discovery includes `links.slackReference` in that mode.
HTML tools are disabled by default.
The JSON index below requires an app or operator bearer in either mode.
The page offers retry after a failed index load and downloads the already authorized JSON with its download button.
Search supports method names, operation names, scopes and argument names.
Select a section or filter to named operations, then open a result for details and its Slack documentation.
The page URL preserves the filters for sharing.

Fetch `/v1/discovery` with a valid app or operator bearer and follow `links.slackCapabilities` with the same bearer for the release's machine-readable Slack index.
It requires Tableau sign-in but no Slack connection, so it is useful before installing a Slack app or selecting a definition.
It includes links to Slack's original documentation so a builder can check a method's business rules, plan requirements, token eligibility and rate tier.

The [Data App recipes](slack-recipes.md) cover messages, alerts, threads, search, canvases, lists, charts and report sharing.
The [workflow guide](slack-workflows.md) covers files, interactive callbacks and event delivery.
The [organization reporting guide](slack-enterprise.md) covers daily analytics exports, Audit Logs, SCIM, Legal Holds and Slack Status.

## Find a method or event

Use the optional reference page's download button to save the authorized index as `slack.json`.
Without HTML, the app's existing signed-in Service can read the same index with `service.request("/v1/tools/providers/slack.json")` and save that response body as `slack.json`.
Then inspect the downloaded file locally.

```sh
jq '.methods[] | select(.name == "chat.postMessage")' slack.json
jq -r '.methods[] | select(.operation != null) | .operation' slack.json
jq '.events[] | select(.name == "message.channels")' slack.json
```

Each method and event has a short description so builders can search for tasks such as posting an alert or refreshing a member roster.
Each Web API method records its case-sensitive Slack name, HTTP verb, argument names, required fields, documented types, content types and scope references by token type and Slack's rate-limit tier when published.
A null argument type means the source omits a type.
Slack describes additional conditions in the linked method reference, including cases where the caller must supply one of several optional fields.
The index preserves those links for resolving method-specific questions.
A non-null `operation` gives the exact qualified name that an operator can attach to a compatible definition.
A null `operation` means the entry is reference-only or deprecated.
Consult the linked Slack method for credentials and transport requirements before using native routing.
The index grants no Slack scopes and never contains installation credentials.

Event entries identify the documented delivery modes and scopes.
Use the subscription name when configuring a Slack app and inspect the delivered event's type and subtype when dispatching it.
For example, Slack uses `message.channels` for the subscription and sends a `message` payload for channel messages.
The signed HTTP receiver can deliver Events API callbacks to connected Data Apps.
RTM-only entries require a different receiver.
The `slack-incoming-webhook` template stores a channel-specific webhook URL for `slack.webhooks.post`.
The supplemental endpoint inventory records the base URL, HTTP method, path, authorization prerequisites and available named operation for separate Slack APIs.

The `references` collections link platform schemas and setup guidance separately from executable methods.
They cover scopes, Block Kit (including data visualization), interaction payloads, views and surfaces, app manifests, workflow runtime and steps, Slack Connect, incoming webhooks, GovSlack, Enterprise Search, OAuth and identity, Calls, signed Events and Socket Mode.
Each collection records a stable `id`, a `kind` that distinguishes input schemas, authorization, configuration, external receivers or runtimes, and named official documentation links.
These links do not add operation bindings or install a receiver, workflow runtime or webhook authority.
The `supplemental.workflows` entries identify report workflows and steps, including external report uploads, List export handles and bounded remote references.
The `supplemental.inbound` entries identify the templates that receive signed slash commands, Block Kit actions, shortcuts and modal lifecycle callbacks.
The [interactive report template](slack-block-kit.md) answers signed external-menu suggestions and validates modal submissions against configured choices and field rules.
Applications can host their own callback when options or validation depend on live data.

```sh
jq '.references[] | select(.id == "block-kit")' slack.json
jq '.references[] | select(.id == "interaction-payloads")' slack.json
jq '.references[] | select(.id == "scopes")' slack.json
```

## Call a native method

Use `service.fetch` with a compatible Slack definition and the method's case-sensitive path.
For example, post to a channel accessible to the connected account with `chat:write`.

```ts
const response = await service.fetch("workspace-chat", "/chat.postMessage", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ channel: selectedChannelId, text: "The daily report is ready." }),
});
const message = await response.json();
if (!response.ok || message.ok !== true) throw new Error(message.error ?? "Slack request failed");
```

Native requests return Slack's response, including its errors and pagination fields.
If a write may already have reached Slack, inspect its outcome before issuing it again.
Replace old one-request operation bindings with native calls, then remove the unused bindings from their definitions.

## Attach a workflow operation

| Operation | Behavior |
| --- | --- |
| `slack.files.upload-report` | Transfer and finalize a small report with recoverable Slack file identity. |
| `slack.webhooks.post` | Validate a message and acknowledge delivery to an installed incoming webhook. |
| `slack.files.remote.add` and `slack.files.remote.update` | Register a bounded reference to a report hosted elsewhere. |
| `slack.slack-lists.download.start` and `slack.slack-lists.download.get` | Start an export and check its status with the original format options. |
| `slack.admin.analytics.get-file` | Decode selected rows from an Enterprise analytics export. |

Use `tdas packages operations slack` with operator credentials to list the seven operations.
Run `tdas packages operation slack.files.upload-report` to inspect its contract.
Configure a compatible definition and obtain the Slack grants required by the workflow.
For example, report uploads require `files:write`, access to the destination channel, and both approved Slack upload origins.

```sh
tdas definitions bind workspace-chat slack.files.upload-report
```

After sign-in, the Data App can inspect attached operations through authenticated discovery and call them with `service.capability`.
Use `tdas definitions unbind workspace-chat slack.files.upload-report` to detach the operation.

## Source and refresh

The checked-in snapshot drives the downloadable Slack reference.
Named-operation links come from the explicit Web API workflow registration and the supplemental endpoint and workflow inventory.
The release build uses local inputs and requires no Slack account or network lookup.
Each source page comes from the official Slack method or event inventory, including nested message subtypes.
Rebuild the snapshot deliberately when Slack publishes changes.

```sh
node scripts/build-slack-index.ts --refresh
node scripts/build-slack-index.ts --check --audit-sources
```

Review changes to scopes, argument encodings, verbs, event categories and operation coverage before using a refreshed release.
Slack publishes separate references for methods, events and rate limits. [Web API methods](https://docs.slack.dev/reference/methods/) · [Events](https://docs.slack.dev/reference/events/) · [Rate limits](https://docs.slack.dev/apis/web-api/rate-limits/)
