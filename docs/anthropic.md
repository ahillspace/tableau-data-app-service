# Claude API through Anthropic

The `anthropic` catalog template connects the direct Claude Platform API at `https://api.anthropic.com`.
The `anthropic` package supports model discovery, text and structured-output Messages, input token counting and asynchronous Message Batches.
Each named invocation makes exactly one upstream request, uses the shared bounded JSON reader and performs no automatic retry.
It does not execute tools, browse, run an agent loop or manage a conversation on the server.

## Credentials, workspace and version

Use a Claude Platform API key with access to the intended workspace and models.
The template is shared by default, so use a service account key for a shared workload; choose personal definition ownership when each viewer supplies their own key.
The definition uses static Bearer placement: the service sends `Authorization: Bearer <key>`.
This matches current [Claude Platform authentication](https://platform.claude.com/docs/en/manage-claude/authentication); legacy `x-api-key` also exists but is not used by this template.
The service seals the key and does not return it to a Data App.
No OAuth scopes are requested: `scopes: []` does not grant API permissions or broaden a key's workspace access.
Key creation, model entitlement, usage limits and expiration remain Anthropic account settings.
This integration does not reuse Claude subscription credentials, establish Workload Identity Federation, or implement App Attest.

Configure the template's trusted-site audience, create a definition such as `claude-api`, and set its shared token through the existing operator credential API.
For a personal definition, use the browser SDK's existing owner-bound credential method with a key collected through the app's setup UI:

```ts
await service.setCredential("claude-api", { kind: "token", value: apiKeyFromSetup });
```

Discard the key from UI state after setup and never embed it in app source or an operation's options.
Static API keys are not automatically refreshed; rotate or replace an expired/revoked key through credential setup.

Every named request sends `anthropic-version: 2026-10-21`.
The API version is deliberately fixed, not inferred from a selected model or a local SDK version.
The [versioning contract](https://platform.claude.com/docs/en/api/versioning) permits new output variants, so results retain additional fields, block types and stop reasons.
The [2026-10-21 migration](https://platform.claude.com/docs/en/api/migration-2026-10-21) removes `temperature`, `top_p` and `top_k`; the named input contracts reject these parameters.
These contracts also accept only text input, avoiding the version's role-specific document/citation migration cases.
For other API versions or richer supported input shapes, use native routing with an explicit version header and the corresponding official contract.

Bindings accept `options.workspaceId` and translate it to `anthropic-workspace-id`.
A key able to act in several workspaces requires that header; a key scoped to one workspace can omit it, and a supplied value must match that workspace.
Obtain the `wrkspc_` ID from the Claude Console's Workspaces page.
The header selects an authorized workspace; it does not grant access or convert a workspace key into an organization key.
The named binding option does not constrain the native request surface or replace the definition's audience and key permissions.

## Bind the operations

Save an operation map such as the following and apply it with `tdas definitions update claude-api operations.json`.
Set the real workspace ID when the key requires it; otherwise use `options: {}`.
Preserve existing entries when updating an established definition because the map replaces its bindings.

```json
{
  "operations": {
    "anthropic.models.list": {
      "contractMajor": 1, "enabled": true, "options": {}
    },
    "anthropic.messages.count-tokens": {
      "contractMajor": 1, "enabled": true, "options": {}
    },
    "anthropic.messages.create": {
      "contractMajor": 1, "enabled": true, "options": {}
    }
  }
}
```

| Operation | Input | Output |
| --- | --- | --- |
| `anthropic.models.list` | Optional `limit` (1-1000), `after_id`, `before_id`. | One page of `data` model records, `has_more`, nullable `first_id` and `last_id`; additional model capabilities remain present. |
| `anthropic.messages.count-tokens` | Explicit `model`, text `messages`, optional top-level `system`. | `input_tokens` and any additional upstream fields. |
| `anthropic.messages.create` | The same conversation inputs, required positive integer `max_tokens`, optional `stop_sequences`. | The complete validated message envelope including every content block, `model`, `stop_reason`, `stop_sequence`, usage and additional fields. |

The [Models API](https://platform.claude.com/docs/en/api/models/list) is discovery, not a promise that every listed model is suitable for the app.
Let the viewer or application choose a returned model ID explicitly; there is no hard-coded default or automatic model fallback.
When `has_more` is true, use `last_id` as the next `after_id` to advance through model pages.
Model availability, capabilities and limits can change independently of the service release.

## Count and generate text

The [Messages API](https://platform.claude.com/docs/en/api/messages/create) is stateless: send a single user message for a prompt, or include the relevant user/assistant turns for a conversation.
Use top-level `system` for system guidance; this narrow contract does not accept a system-role item.
Text content may be a string or an array of `{ type: "text", text: "..." }` blocks.
Applications own history retention and which information they send.

```ts
const definition = "claude-api";
const models = await service.capability<{
  data: { id: string; display_name: string }[]; has_more: boolean; last_id: string | null;
}>(definition, "anthropic.models.list", { limit: 20 });
// Choose a model in the app UI, then supply its exact ID.
const model = selectedModelId;
const conversation = {
  model,
  system: "Summarize only the report information supplied by the user.",
  messages: [{ role: "user", content: "Revenue increased from 40 to 43 this week." }],
};
const count = await service.capability<{ input_tokens: number }>(
  definition, "anthropic.messages.count-tokens", conversation,
);
const result = await service.capability<{
  content: { type: string; text?: string }[];
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number; [key: string]: unknown };
}>(definition, "anthropic.messages.create", { ...conversation, max_tokens: 256 });
const text = result.content.filter(block => block.type === "text").map(block => block.text ?? "").join("");
```

The [token-count endpoint](https://platform.claude.com/docs/en/api/messages/count_tokens) counts input without generating a response; it is not an output-length or cost guarantee.
The named generation contract requires `max_tokens > 0` and always sends `stream: false`; native routing supports other documented modes, including the API's zero-token cache population request.
Model-specific output limits still apply.
Counting and generation are separate calls, not an atomic quote or billing reservation.
Do not call count automatically before every generation unless the app needs it.

Inspect the returned `stop_reason` before treating the text as a completed answer.
A refusal remains a successful message result for the app to present appropriately, and `max_tokens` can indicate incomplete output.
The package keeps all content blocks, including unknown future block types, and preserves usage details instead of flattening the response into one string.
It never interprets a returned tool request as permission to execute a tool.
The named input does not accept `tools`, MCP configuration, files, images or networked-agent settings.
Use native APIs for additional provider features with their documented contracts.

## Structured results and batches

For extraction or classification, add `output_config.format` to the inputs for `anthropic.messages.create` or `anthropic.messages.count-tokens`.
Supply `type: "json_schema"` and a supported JSON Schema in `schema`.
Use a model that supports the format.
Check the returned stop reason, select the text block and validate its JSON against the application schema before saving a row. [Structured output](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)

Attach `anthropic.batches.create` to submit up to 1,000 independent Messages requests within the service's request size limit.
Give each source row a unique `custom_id` and include its explicit model and output budget under `params`.
Record the returned batch ID after submission.
An interrupted submission can have a billable upstream outcome.
Use `anthropic.batches.list` to inspect recent batches and `anthropic.batches.get` to read an existing batch's processing status and request counts.
`anthropic.batches.cancel` requests cancellation and returns the provider's current state.
Already-running requests can complete after cancellation was requested. [Batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing)

When processing has ended, invoke `anthropic.batches.results` with the batch ID.
The named operation parses the fixed results endpoint as JSON Lines and preserves each record's `custom_id` and `result.type`.
Join on that ID because the provider can deliver results out of submission order.
Results may contain succeeded, errored, expired and canceled requests in the same batch.
A named result is limited to 1,000 lines and 8 MiB.
For a larger result, stream the documented `/v1/messages/batches/{id}/results` path through `service.fetch` using the definition's configured host and the same version and workspace headers. [Batch results](https://platform.claude.com/docs/en/api/messages/batches/results)

## Stream through the native SDK

Named operations return JSON, so request [Claude SSE streaming](https://platform.claude.com/docs/en/build-with-claude/streaming) through the existing `service.fetch` instead.
The native route streams the provider's response body with backpressure and preserves its HTTP status and event content.
It does not provide a presigned inference URL, establish a direct browser connection to Anthropic, or reveal the API key.
The SDK sends the service bearer to the service and uses manual redirect handling.

This example displays the raw event stream in an existing `<pre id="claude-events">` while the app develops its event UI:

```ts
const cancel = new AbortController(); // Wire cancel.abort() to the app's Cancel action.
const response = await service.fetch("claude-api", "/v1/messages", {
  method: "POST", signal: cancel.signal,
  headers: {
    "Content-Type": "application/json",
    "anthropic-version": "2026-10-21",
    // Required for keys that can act across workspaces:
    // "anthropic-workspace-id": selectedWorkspaceId,
  },
  body: JSON.stringify({ model: selectedModelId, max_tokens: 256,
    messages: [{ role: "user", content: "Summarize the supplied weekly report." }], stream: true }),
});
if (!response.ok) throw new Error(`Claude API HTTP ${response.status}`);
if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body)
  throw new Error("Expected a Claude event stream");
const target = document.querySelector("#claude-events");
if (!target) throw new Error("Missing stream display");
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
try {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    target.append(document.createTextNode(value));
  }
} finally {
  await reader.cancel();
  reader.releaseLock();
}
```

For a production answer UI, parse complete SSE records across arbitrary chunk boundaries and dispatch their event types.
Handle text deltas, message/usage updates, completion, ping and error records; an SSE error can arrive after an HTTP 200 response.
Do not treat a network chunk as one event, concatenate JSON events as answer text, or assume EOF proves normal `message_stop` completion.
The raw display above deliberately does not interpret completion or assemble a conversation response.
Cancellation stops reading and cancels the request flow; it does not promise that Anthropic generated no tokens or incurred no usage.
There is no automatic reconnect or replay of an inference request.

## Errors and verification

Named operations use the shared 8 MiB decoded JSON bound and reject malformed success envelopes.
HTTP failures become `provider-http-error`, 429 becomes `provider-rate-limited`, and valid whole-seconds `Retry-After` is retained as `ServiceError.retryAfterSeconds`.
Provider response bodies are not copied into named error messages.
A refusal is not an HTTP failure; retain its stop information and usage in the app.
Native responses preserve provider status, headers and body, including [Claude's error envelopes](https://platform.claude.com/docs/en/api/errors).
A failed or interrupted response can still represent usage; retry only after the app has considered that outcome.

`node --test test/anthropic.test.ts` verifies template and package binding, static Bearer placement using synthetic material, exact request paths and version/workspace headers, multi-turn payloads, model paging, token counting, multiple output blocks, refusal/stop variants, usage preservation, malformed envelopes, errors and no retries.
A synthetic transport test exercises the actual browser SDK's native SSE response, manual redirect setting and untouched provider 429.
These tests establish local contract behavior, not live model availability, Anthropic billing, authorization acceptance, inference quality or end-to-end deployed streaming.
No real API key or chargeable inference request was used.
