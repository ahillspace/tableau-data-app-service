# Gemini Developer API

The `gemini` template connects the Gemini Developer API with a sealed API key.
The `gemini` package provides five named operations for model discovery, token counting, text/structured generation and text embeddings.
Every invocation makes one upstream request with no automatic retry, model fallback, tool execution or networked agent loop.
These are the native `v1beta` REST methods on `https://generativelanguage.googleapis.com`, not the newer Interactions API or a Live WebSocket session.

## API key and Vertex distinction

Create a Gemini Developer API key through the supported Google AI Studio/project setup and submit it through the service's normal write-only credential API.
The template sends it server-side as `x-goog-api-key`, not a query parameter or an invented Bearer token.
It allows exactly `https://generativelanguage.googleapis.com/v1beta`.
The current official [API-key guide](https://aistudio.google.com/docs/api-key) distinguishes standard keys from service-account-bound authorization keys.
New AI Studio keys have defaulted to authorization keys since May 28, 2026, and unrestricted standard keys are rejected; appropriately restricted standard keys can still work under the documented policy.
Authorization-key binding does not turn this header credential into a service-account JSON private-key import.

The existing `google-service-account` template is a separate Vertex AI integration: it uses OAuth service-account credentials, Cloud resource paths and `aiplatform.googleapis.com` hosts.
Do not place Vertex access tokens or service-account JSON into the `gemini` key field, or send a Developer API key to an arbitrary Vertex endpoint.
The template requests no OAuth scopes; `scopes: []` does not grant project/IAM access or change key restrictions.
API availability, key identity/restrictions, quota and billing remain Google's project settings.
This package does not reuse a consumer Gemini subscription or browser session credential.

Shared ownership is the default: an operator seals a key for the definition's intended audience.
Personal ownership is also supported when each viewer supplies a separately authorized key:

```ts
await service.setCredential("gemini-api", { kind: "token", value: apiKeyFromSetup });
```

Discard the key from UI state and never put it in a binding, URL or app source.
The service does not return the stored value or rotate static keys automatically.
A personal failure does not fall back to a shared project/key.
A shared request uses the configured key's project/identity rather than establishing a separate Google identity for the Tableau viewer.

## Attach operations and select a model

Attach needed operations with `contractMajor: 1`, `enabled: true` and `options: {}`.
For example, apply this map using `tdas definitions update gemini-api operations.json`:

```json
{
  "operations": {
    "gemini.models.list": { "contractMajor": 1, "enabled": true, "options": {} },
    "gemini.models.get": { "contractMajor": 1, "enabled": true, "options": {} },
    "gemini.tokens.count": { "contractMajor": 1, "enabled": true, "options": {} },
    "gemini.content.generate": { "contractMajor": 1, "enabled": true, "options": {} },
    "gemini.content.embed": { "contractMajor": 1, "enabled": true, "options": {} }
  }
}
```

Preserve other enabled entries when replacing an existing operation map.
The package requires static key authentication; it does not perform project enrollment, model access approval or token exchange.

| Operation | Input | Result |
| --- | --- | --- |
| `gemini.models.list` | `pageSize` (default 50, 1-1000), optional opaque `pageToken`. | One model page and optional `nextPageToken`. |
| `gemini.models.get` | Explicit canonical `model`, such as a returned `models/MODEL_ID`. | Model metadata, token limits and supported generation methods when provided. |
| `gemini.tokens.count` | Explicit model, text conversation, optional system guidance/JSON schema. | Token-count response, including `totalTokens` and additional metadata. |
| `gemini.content.generate` | The same text inputs, required positive `maxOutputTokens`, optional `candidateCount` (default 1, named max 4). | Ordered candidates/parts, safety, usage, model/response metadata and an explicit outcome. |
| `gemini.content.embed` | Explicit embedding model, text, required task type, optional document title/dimensionality. | One numerical embedding vector and available usage metadata. |

There is no hard-coded model default.
Choose a returned model resource explicitly, inspect its `supportedGenerationMethods` and token/capability limits, and handle a method/model incompatibility as a provider failure.
A discovery entry does not promise that every account/tier can execute every feature or that a model is generally available rather than preview.
Model resources accept `models/` plus a simple model ID, without another slash, URL, query or fragment.
Follow [model discovery](https://aistudio.google.com/api-reference/models) and [List Models pagination](https://aistudio.google.com/api-reference/models/list-models); keep the same page size/key context when passing a returned page token.
No returned URI is followed automatically.

## Text and structured generation

Inputs accept `contents` as ordered `user`/`model` turns with ordered text parts.
Optional `system` becomes a top-level text `systemInstruction`; the app owns which history/data to send.
The package does not accept tools, function declarations, code execution configuration, file URIs, uploads or multimodal input.
It never resolves a JSON Schema reference by making another network request.

The current [public v1beta discovery document](https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta) defines `generationConfig.responseFormat.text` with `TEXT_PLAIN` or `APPLICATION_JSON` and a JSON `schema`.
The named `jsonSchema` input maps to that current format; it does not send the deprecated `responseSchema`/`_responseJsonSchema` configuration.
Without `jsonSchema`, the request explicitly selects plain text output.
The provider still validates model compatibility and its supported JSON Schema subset.
See [Generate Content](https://aistudio.google.com/api-reference/generate-content/generate-content) and [structured outputs](https://aistudio.google.com/docs/structured-output).
Some general guides now use the Interactions API by default; these named methods deliberately retain the documented GenerateContent REST contract.

```ts
const selectedModel = selectedModelResource; // Exact models/... value chosen from discovery.
const conversation = {
  model: selectedModel,
  system: "Use only the report supplied in the user's message.",
  contents: [{ role: "user", parts: [{ text: "Revenue rose from 40 to 43." }] }],
  jsonSchema: {
    type: "object", properties: { change: { type: "integer" } }, required: ["change"],
  },
};
const count = await service.capability<{ totalTokens: number }>(
  "gemini-api", "gemini.tokens.count", conversation,
);
const generated = await service.capability<{
  outcome: "complete" | "incomplete" | "blocked" | "no-candidates" | "action-blocked";
  blockedPartCount: number;
  response: {
    candidates?: { finishReason?: string; content?: { parts: Record<string, unknown>[] } }[];
    promptFeedback?: Record<string, unknown>; usageMetadata?: Record<string, unknown>;
  };
}>("gemini-api", "gemini.content.generate", { ...conversation, maxOutputTokens: 256 });
if (generated.outcome !== "complete") throw new Error("Gemini did not return a complete text response");
const first = generated.response.candidates?.[0];
const text = first?.content?.parts
  .filter(part => typeof part.text === "string" && part.thought !== true)
  .map(part => part.text as string).join("") ?? "";
const structured = JSON.parse(text); // Validate against the app's schema before using the values.
```

The [countTokens](https://aistudio.google.com/api-reference/tokens/count-tokens) request uses only `generateContentRequest`, including the explicit model/system/schema settings; it does not combine that wrapper with a competing top-level `contents` input.
Counting input is not generation, an output-size guarantee, a cost reservation or a reason to call another method automatically.
The generation's `maxOutputTokens` and model-specific restrictions still apply.

Candidate and part order remain intact; the package does not flatten different candidates into one answer or discard safety/usage metadata.
`complete` means the requested number of candidates each reported `STOP` and contained visible non-thought text.
It does not establish factual correctness or JSON/schema validity.
`MAX_TOKENS`, unknown/missing completion reasons, missing final text and fewer-than-requested candidates produce `incomplete`.
Prompt/candidate blocking is exposed as `blocked`, and a response without candidates or a known block becomes `no-candidates`.
No-candidate/incomplete results can still have usage; do not describe them as unbilled or automatically resubmit them.

If an output part unexpectedly contains `functionCall`, `functionResponse`, `executableCode`, `codeExecutionResult` or the equivalent tool fields recognized by the package, its executable payload is replaced with an ordered placeholder containing `blockedExecutablePart`/`blockedKinds`.
The result becomes `action-blocked` and counts those parts; no generated name, argument or code is dispatched or promoted into an operation call.
Other candidate metadata and finish/safety/usage evidence remain available.
Ordinary generated text, including text that resembles code or commands, remains untrusted text; render it as text and never evaluate it automatically.
Native routing does not apply this named-output projection.

## Embed report descriptions for semantic retrieval

`gemini.content.embed` is a separately attachable [embedContent](https://aistudio.google.com/api-reference/embeddings) operation, useful for a Data App that indexes report descriptions or clusters short business text.
Select an embedding-capable, appropriate-lifecycle model explicitly; a text-generation model is not automatically an embedding model.
Use `RETRIEVAL_DOCUMENT` to index documents and `RETRIEVAL_QUERY` for search text against the same vector index.
Keep model/version and dimensionality consistent when comparing vectors; changing them can require rebuilding the index.
The app owns storage, similarity search and what data is indexed.

```ts
const embedded = await service.capability<{ embedding: { values: number[] } }>(
  "gemini-api", "gemini.content.embed", {
    model: selectedEmbeddingModelResource,
    text: "Weekly regional revenue report with North/South comparisons.",
    taskType: "RETRIEVAL_DOCUMENT", title: "Regional revenue",
  },
);
const vector = embedded.embedding.values;
```

The request uses current `embedContentConfig` fields and sets `autoTruncate: false`; overlong input should fail rather than silently become a different document.
Optional `outputDimensionality` has a named bound of 1-4096, with the actual supported size determined by the selected model.
The title input is accepted only for `RETRIEVAL_DOCUMENT`.
Text-only named embedding does not upload files, run OCR, execute code or enable audio/video processing.
Other advertised embedding task types remain explicit inputs, not inferred from text.

## Native SSE and other API methods

Named generation returns one bounded JSON response.
For [streamGenerateContent](https://aistudio.google.com/api-reference/generate-content), use the existing native `service.fetch` with `alt=sse` and a validated selected model:

```ts
const model = selectedModelResource;
if (!/^models\/[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(model)) throw new Error("Invalid model resource");
const cancel = new AbortController(); // Wire cancel.abort() to the app's Cancel action.
const response = await service.fetch("gemini-api", `/${model}:streamGenerateContent?alt=sse`, {
  method: "POST", signal: cancel.signal, headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Summarize the supplied report." }] }],
    generationConfig: { maxOutputTokens: 256, responseFormat: { text: { mimeType: "TEXT_PLAIN" } } } }),
});
if (!response.ok) throw new Error(`Gemini HTTP ${response.status}`);
if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
  throw new Error("Expected a Gemini event stream");
const target = document.querySelector("#gemini-events");
if (!target) throw new Error("Missing raw stream display");
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
try {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    target.append(document.createTextNode(value));
  }
} finally {
  await reader.cancel(); reader.releaseLock();
}
```

This development example displays raw event text in an existing `<pre id="gemini-events">`.
A production UI must parse complete SSE records across arbitrary network chunks, track candidate indices/parts, process safety/errors/usage updates and verify final completion.
It must also treat any generated tool/code payload as inert untrusted data; native output bypasses the named executable-part blocking.
EOF, cancellation or an HTTP 200 stream alone does not prove a complete answer or no usage.
The service streams the native response with backpressure and manual redirects; it exposes no provider key or presigned inference URL and makes no automatic reconnect/replay.
Other versions, Interactions, Live, files, batches and multimodal methods require their own native protocols and explicit app design.

## Verification limits

Named operations use the shared 8 MiB decoded JSON bound, reject malformed successes and normalize HTTP/429 failures without copying arbitrary provider diagnostic bodies.
Valid whole-seconds `Retry-After` is retained; there is no fallback model or automatic business retry.
`node --test test/gemini.test.ts` verifies header placement with synthetic material, explicit model/path validation, model paging, five REST contracts, current structured/embedding config, count-token wrapper exclusivity, ordered candidates/parts, safety/usage, no-candidate/incomplete outcomes, blocked executable payloads, malformed responses and no retries.
Request fields were checked against the official documentation and public v1beta discovery schema, without live inference or private account access.
These tests do not prove current model entitlement, key acceptance, JSON/schema adherence, vector quality, quota/billing behavior or deployed SSE completion.
No real API key, payment or chargeable generation/embedding request was used.
