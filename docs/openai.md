# OpenAI API inference for Data Apps

The OpenAI provider package supports API model discovery, text and code generation, response usage, input token counting, text embeddings and asynchronous batch inference.
It uses the [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create), not a local Codex agent.
The package performs no shell, tool or command execution, and does not run an autonomous coding loop.

## Connect an API project

Create an independent definition from the `openai` catalog template, choose its audience, and connect an OpenAI API project key through the operator's write-only credential flow.
The template defaults to shared ownership; operators can choose personal ownership when viewers should connect their own API keys.
TDAS seals the key and applies it as a bearer credential at checkout.
Data Apps never receive the stored key.
Use an OpenAI API credential authorized for the intended organization and project.
ChatGPT subscriptions, Codex sign-in sessions and subscription OAuth credentials are not reused by this package.

The fixed host is `https://api.openai.com/v1` and the authentication method is `static`.
Each attached operation accepts optional public configuration `{ organization, project }` for the `OpenAI-Organization` and `OpenAI-Project` headers documented in the [API authentication guidance](https://developers.openai.com/api/reference/overview).
These are account identifiers, not keys.
The credential's actual permissions remain authoritative, and setting a project header grants no additional access.
No default model is selected.

## Operations

| Operation | Input | Result |
| --- | --- | --- |
| `openai.models.list` | `{}` | Native model list visible to the connected API credential. |
| `openai.models.get` | `{ model }` | One model's metadata. |
| `openai.embeddings.create` | Explicit model, one text or an array of up to 128 texts, optional dimensions. | Float vectors with source indices, model identity and token usage. |
| `openai.responses.create` | Required `model` and `input`; optional generation settings. | Full native response, including ordered `output`, `status`, `usage`, refusals, errors and incomplete details. |
| `openai.responses.get` | `{ response_id }` | A response retained by OpenAI for this project; a nonstored response cannot be retrieved later. |
| `openai.responses.input-tokens` | Required `model` and `input`; optional matching input settings. | Native `response.input_tokens` count without generating output. |

Model discovery follows the [Models API](https://developers.openai.com/api/reference/resources/models/methods/list).
A listed model is not proof that it supports Responses, structured output, sampling controls or a particular reasoning effort.
Model-specific availability and parameter support are enforced by OpenAI.
The [GPT-5.3-Codex API guide](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-5.3-codex) explicitly documents the `gpt-5.3-codex` coding model for the Responses API.
That is an example callers can select, not a package default or a guarantee of access for every project.
Calling a coding model here produces inference output; generated code is not executed.

## Create embeddings for data rows

Pass the selected embedding model and the input strings in source order.
Use each returned vector's zero-based `index` to join it to the corresponding input.
The named operation verifies that every input has one vector and all vectors have the expected dimension.
Choose a smaller batch or request fewer dimensions on a compatible model when a result approaches the 8 MiB response limit.
The API reports prompt and total token usage with the response.
Keep the model and dimensions with stored vectors so later queries can use the same representation. [Embedding endpoint](https://developers.openai.com/api/reference/resources/embeddings/methods/create)

## Generate text, code or structured data

```ts
const result = await service.capability("openai", "openai.responses.create", {
  model: "gpt-5.3-codex",
  input: [
    { role: "developer", content: "Explain code clearly and concisely." },
    { role: "user", content: "Explain how an array reduce operation works." },
  ],
  reasoning: { effort: "medium" },
  max_output_tokens: 1000,
  store: false,
});
```

`input` accepts a plain string or ordered role messages using `user`, `assistant`, `system` or `developer`.
Messages accept string content or typed `input_text` parts.
Assistant message `phase` values are preserved, including `commentary` and `final_answer`.
This matters for [Codex model follow-up messages](https://developers.openai.com/api/docs/models/gpt-5.3-codex).
Named inputs deliberately exclude tool definitions, tool outputs, images, files and arbitrary request headers.

Optional settings include `instructions`, `reasoning`, `text`, `temperature`, `top_p`, `max_output_tokens`, `metadata`, `truncation` and a provider-stored `previous_response_id`.
The `text.format` setting supports text, JSON-object mode or a named JSON Schema with an explicit schema and optional strict mode.
Named OpenAI operations reject HTTP integer literals that would change when forwarded, including nested schema bounds in generation, token counting, report analysis and batch input.
These requests return `invalid-request` with the affected input field before contacting OpenAI.
Lossless integer values and ordinary decimals remain accepted.
The service cannot recover a value that a client rounded before sending.
Use only settings supported by the selected model; the package does not guess or silently remove incompatible parameters.
The request explicitly disables streaming, background execution and tool choice.
`store` defaults to `false` and is sent explicitly, overriding the provider's storage default for named generation calls.

The result keeps every native output item in provider order.
Do not assume `output[0]` is an assistant text message: reasoning items, multiple message phases and refusals are possible.
Inspect the response `status`, item status, content types and `incomplete_details` before treating the response as complete.
Response and item-level errors or refusal content remain part of the native result.
The package does not flatten text or replace an incomplete response with a successful string.
Usage contains the provider's input, output, total and detailed token accounting when supplied; it is not an invoice or an account-wide usage ledger.

Use [input token counting](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count) to inspect the selected model's input accounting before requesting generation.
The input count does not predict reasoning tokens, output length or final cost.
No live inference or key-dependent token-count request was performed to implement or verify this package.

## Storage and retrieval

Explicitly choose `store: true` only when the app needs provider-side response retention and that retention fits the connected project's settings.
Keep the returned response ID and use `openai.responses.get` to retrieve that stored response.
OpenAI enforces storage availability and project access; TDAS does not invent local retention state or cache model responses.
An ID from a `store: false` request is not a durable retrieval handle.
Retrieval behavior follows the [stored response endpoint](https://developers.openai.com/api/reference/resources/responses/methods/retrieve).
For full stateless item continuation beyond role messages, use the native API and preserve the documented output item structure.

## Native SSE streaming

Named operations return one bounded JSON result.
For streaming, use the same connected definition through native routing and set `stream: true` on the Responses request, following the [OpenAI streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses).
The SDK holds the TDAS bearer and TDAS injects the sealed OpenAI key.

```ts
const controller = new AbortController();
const response = await service.fetch("openai", "/responses", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "text/event-stream" },
  body: JSON.stringify({
    model: "gpt-5.3-codex",
    input: "Explain this function without executing it.",
    store: false,
    stream: true,
    tools: [],
    tool_choice: "none",
  }),
  signal: controller.signal,
});
if (!response.ok || !response.body) throw new Error(`OpenAI HTTP ${response.status}`);
// Feed these decoded chunks to the app's SSE parser, retaining data between chunks.
for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
  sseParser.feed(chunk);
}
```

`sseParser` is the Data App's SSE parser, not a TDAS API.
Network chunks are not complete SSE events: buffer framing, join multiline `data` fields, then decode the event JSON.
Retain event type, sequence numbers, output indexes and content indexes when assembling the final output.
Handle refusal, incomplete, failed and error events as well as text deltas and completed responses.
Cancel through the request's `AbortController`; interruption is not proof that provider work was never admitted or billed.
Native provider errors retain their HTTP status and body instead of being converted to named-operation errors.

## Limits and verification

Named JSON results are capped at 8 MiB and are never automatically retried.
HTTP failures produce `openai-http-error`; rate responses produce `openai-rate-limited` with a validated integer `retryAfterSeconds` when supplied.
An OpenAI 429 can also indicate exhausted quota, so a retry hint does not establish that retrying will succeed.
Malformed, unexpected or oversized responses produce `openai-invalid-response` or `openai-response-too-large` without reflecting provider error text or credentials.
The shared `upstream` field indicates whether the request may have been sent; do not replay a possible paid generation automatically.
Automated tests cover template validity, explicit model selection, fixed paths and project headers, text and role inputs, storage defaults, full ordered output and usage, token counting, credential rejection, limits and failure behavior with synthetic responses.
No authenticated OpenAI call, paid inference or live mutation was used for verification.

## Batch inference over Data App rows

Attach the batch operations that the app needs to the same OpenAI project definition.
The Batch API accepts tagged JSONL requests and processes them asynchronously within its supported 24-hour window.
Each file targets one endpoint and one model.
Match resulting rows to source records using `custom_id`, since OpenAI can return records out of input order.
[OpenAI Batch API guide](https://developers.openai.com/api/docs/guides/batch)

| Operation | Use in a Data App |
| --- | --- |
| `openai.batches.upload-input` | Supply `endpoint` and an array of `{ custom_id, body }` rows for Responses or embeddings. The service constructs a batch-purpose multipart file and returns its OpenAI file ID. |
| `openai.batches.create` | Supply that `input_file_id` and its endpoint to submit a billable batch. Save the returned batch ID before scheduling a later status check. |
| `openai.batches.list` | List one page of project batches. Use the returned `last_id` as `after` when `has_more` is true. |
| `openai.batches.get` | Inspect a known ID, including status, validation errors, lifecycle timestamps and request counts when available. |
| `openai.batches.results` | Pass a batch ID and `kind: "output"` or `"error"`. TDAS resolves the selected file from the batch and returns native rows with per-request successes and failures. A null file ID and empty rows identify a file that is unavailable for the reported state. |
| `openai.batches.cancel` | Request cancellation once and inspect the returned state. A batch can stay in `cancelling` while work finishes, and completed requests can still incur charges. |

For example, create the input file for a classification job using stable row IDs.

```ts
const endpoint = "/v1/responses";
const file = await service.capability<{ id: string }>("models", "openai.batches.upload-input", {
  endpoint,
  requests: tickets.map(({ id, summary }) => ({
    custom_id: id,
    body: { model: selectedModel, input: summary, instructions: "Classify this ticket by topic." },
  })),
});
const batch = await service.capability<{ id: string; status: string }>(
  "models", "openai.batches.create", { endpoint, input_file_id: file.id },
);
```

Saving the file ID also lets an operator identify the input if submission fails before the app receives a batch ID.
A lost submission response can leave a live batch in the project.
Reconcile the input file ID against the batch list before issuing a second create.
The named upload accepts at most 256 rows and 2 MiB of encoded JSONL, subject to the deployment's request limits.
The results operation returns a complete file of up to 1,000 rows and 8 MiB per call.
Larger files can be streamed through the native Files content route with the project's normal access.
Batch input and result files have their own provider retention even when an individual Responses request uses `store: false`.
[Files upload](https://developers.openai.com/api/reference/resources/files/methods/create) and [batch creation](https://developers.openai.com/api/reference/resources/batches/methods/create).

## Analyze report images and PDFs

Two opt-in direct-API operations accept bounded caller-supplied report media: `openai.responses.analyze-report` and `openai.responses.count-report-tokens`.
Bind each with an exact operator-approved model allowlist, for example `{"project":"proj_reports","allowedModels":["OPERATOR_SELECTED_VISION_MODEL_ID"]}`.
The caller must select one of those exact model IDs; missing approval fails before an upstream request.
The allowlist governs these report operations and does not change existing text, embeddings or batch bindings.
Model discovery is not proof of image/PDF capability or account entitlement.
Select a Responses-compatible vision model; a Codex-branded model must explicitly support the intended media input before approving it.

Report input uses native Responses user-message blocks:

```json
{
  "model": "OPERATOR_SELECTED_VISION_MODEL_ID",
  "input": [{
    "role": "user",
    "content": [
      {"type":"input_text","text":"Summarize the report and distinguish observations from uncertainty."},
      {"type":"input_image","image_url":"data:image/png;base64,BASE64_PNG_BYTES","detail":"high"},
      {"type":"input_file","filename":"report.pdf","file_data":"data:application/pdf;base64,BASE64_PDF_BYTES"}
    ]
  }],
  "max_output_tokens": 2048,
  "store": false
}
```

The base64 placeholders above must be replaced with actual canonical base64 bytes from the caller's report.
PNG and JPEG images and PDF documents are supported; URLs, hosted file IDs, path names, other MIME formats and tools are rejected.
Only user messages carry report media; instructions and existing strict JSON-schema text format options remain available.
The operation forces `store:false`, `stream:false`, `background:false`, `tools:[]` and `tool_choice:"none"`.
It does not reuse a previous response, upload a file, fetch embedded/external URLs, browse, execute code, call computer-use tools or run a coding agent.

Local limits are deliberately below provider maxima: 1-8 media blocks across 1-8 messages, at most 16 content blocks per message, 2 MiB decoded per file, 4 MiB total decoded media, 64 KiB combined input text/instructions and 6 MiB serialized input JSON.
Output tokens default to 2048 and are capped at 8192.
An installation's HTTP/operation byte limits may be lower and apply first; base64 adds about one third to byte size.
Canonical encoding and MIME signatures are checked without decoding image pixels or parsing PDF structure.
The provider still validates actual image/PDF integrity, dimensions, encryption, page count and model context capacity.
Do not treat the signature check as document sanitization or a guarantee that a provider will accept the file.

For counting, send the same model, native `input`, instructions, text format and reasoning options to `openai.responses.count-report-tokens`, omitting generation-only fields such as `max_output_tokens` and `store`.
This calls `/v1/responses/input_tokens` with tools disabled and returns native input token counts; it is not an output-token, cache-hit or final-bill prediction.
PDF input can include both extracted text and page images, increasing usage.
Existing ordered output items, usage details, annotations/citations, refusals and incomplete state are preserved instead of being flattened into a successful text answer.
Review stop/incomplete state before using extracted values in a dashboard.
No inference, token-counting call or charge was incurred during implementation; tests use synthetic provider replies.

Sources: [Responses image inputs](https://developers.openai.com/api/docs/guides/images-vision), [PDF/file inputs](https://developers.openai.com/api/docs/guides/file-inputs), and [input token counting](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens).
