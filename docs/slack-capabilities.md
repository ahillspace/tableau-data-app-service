# Slack capability index

Open `/v1/tools/providers/slack.html` or follow `links.slackReference` in discovery to browse the searchable index without signing in.
Search supports method names, operation names, scopes and argument names.
Select a section or filter to named operations, then open a result for details and its Slack documentation.
The page URL preserves the filters for sharing.

Fetch `/v1/discovery` on the service and follow `links.slackCapabilities` for the release's machine-readable Slack index.
The public index is useful before installing a Slack app or selecting a definition.
It includes links to Slack's original documentation so a builder can check a method's business rules, plan requirements, token eligibility and rate tier.

The [Data App recipes](slack-recipes.md) cover messages, alerts, threads, search, canvases, lists, charts and report sharing.
The [workflow guide](slack-workflows.md) covers files, interactive callbacks and event delivery.
The [organization reporting guide](slack-enterprise.md) covers daily analytics exports, Audit Logs, SCIM, Legal Holds and Slack Status.

## Find a method or event

```sh
curl -fsS "$SERVICE_ORIGIN/v1/tools/providers/slack.json" > slack.json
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
A null `operation` has an accompanying `supportReason`; some entries use native routing, some require a different transport, and some are retired.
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

## Attach an operation

Use `tdas packages operations slack analytics` with operator credentials to find capabilities by name and description.
Run `tdas packages operation slack.chat.post-message` to inspect a single contract before binding it.

Create a Slack bot or Slack user definition from the catalog, set its audience, configure the necessary Slack scopes and connect its owner.
For example, posting an alert requires the Slack app's applicable `chat:write` grant and access to the destination conversation.
When adding scopes, complete Slack's authorization process for the changed grant.
Use a personal Slack connection when the upstream action should use the viewer's Slack identity.

Enable posting for the selected definition while preserving its other operation bindings.

```sh
tdas definitions bind workspace-chat slack.chat.post-message
```

To remove this permission from the definition, run `tdas definitions unbind workspace-chat slack.chat.post-message`.
Both commands check the version of the definition and report a conflict if another operator changes it during the update.

After sign-in, the Data App can inspect the selected definition's operations in authenticated discovery.
Call the attached name with the arguments in its contract.

```ts
const posted = await service.capability<{ ok: true; channel: string; ts: string }>(
  "workspace-chat",
  "slack.chat.post-message",
  { channel: selectedChannelId, text: "The daily report is ready." },
);
```

The Web API handler checks the HTTP status and Slack's JSON success flag, returns one response page, and limits the decoded response size to 8 MiB.
Keep Slack timestamps as strings.
To continue a cursor-paginated result, send the returned nonempty `response_metadata.next_cursor` in the method's next `cursor` argument.
For a rate-limited request, `ServiceError.retryAfterSeconds` carries Slack's delay when supplied as a whole number of seconds.
The handler makes one request per invocation.
If a mutation may already have reached Slack, inspect its outcome before issuing it again.
Native Slack responses, including files and provider error bodies, remain available through `service.fetch`.

## Source and refresh

The checked-in snapshot drives both Web API operations and the downloadable index.
Method-specific execution classification now includes the typed Lists export start/get steps and bounded remote report add/update adapters.
Their input/output contracts and transport limits are described in the [workflow guide](slack-workflows.md).
The generated source snapshot already contains these four methods and remains unchanged; named-operation coverage is computed from the installed package.
The release build uses local inputs and requires no Slack account or network lookup.
Each source page comes from the official Slack method or event inventory, including nested message subtypes.
Rebuild the snapshot deliberately when Slack publishes changes.

```sh
node scripts/build-slack-index.ts --refresh
node scripts/build-slack-index.ts --check --audit-sources
```

Review changes to scopes, argument encodings, verbs, event categories and operation coverage before using a refreshed release.
Slack publishes separate references for methods, events and rate limits. [Web API methods](https://docs.slack.dev/reference/methods/) · [Events](https://docs.slack.dev/reference/events/) · [Rate limits](https://docs.slack.dev/apis/web-api/rate-limits/)
