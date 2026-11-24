# AssemblyAI prerecorded transcription

The `assemblyai` package provides a small asynchronous transcription lifecycle with three named operations: upload a small audio asset, create a clipped job and read its status/result.
It uses AssemblyAI because its API supports retrieving stored transcript resources after submission.
Deepgram's [prerecorded guide](https://developers.deepgram.com/docs/pre-recorded-audio) instead states that transcripts are not stored, so a Deepgram request ID would not support an equivalent later-results contract.
Neither provider was called during implementation.

## US/EU credentials and authority

Choose `assemblyai-us` for `https://api.assemblyai.com` or `assemblyai-eu` for `https://api.eu.assemblyai.com`.
Set the matching `options.apiOrigin` on every binding.
Upload, submission and retrieval must use the intended same region and project.
The API key is sealed as the raw `Authorization: API_KEY` header value, with no `Bearer` or `Token` prefix.
The native router's exact allowlist prevents another origin from becoming authorized through binding options.
The presets default to shared ownership for a deliberately configured audience and project budget.
All viewers use that key's authority and billable project, not their own AssemblyAI identity.
Static keys have no refresh exchange; replace revoked/rotated keys through normal credential setup.
The empty OAuth scopes array does not create upstream grants.
See [regional selection](https://www.assemblyai.com/docs/pre-recorded-audio/select-the-region) and the current [API authentication contract](https://www.assemblyai.com/docs/pre-recorded-audio/api-reference/transcripts/get).
The EU option here is prerecorded asynchronous REST, not an assertion about the default real-time endpoint's routing.

## Three operations

| Operation | Request and bound |
| --- | --- |
| `assemblyai.audio.upload` | POST `/v2/upload` with decoded raw bytes from a canonical base64 input, at most 1 MiB. |
| `assemblyai.transcripts.create` | POST `/v2/transcript` for a prior AssemblyAI upload URL, explicitly chosen model list and an explicit end position at most 600,000 milliseconds. |
| `assemblyai.transcripts.get` | GET `/v2/transcript/{id}` once; returns pending/error/completed state and bounded text/words. |

The upload operation's base64 wrapper is a small-file convenience for a JSON capability call, not the upstream upload protocol.
The upstream request is `application/octet-stream` bytes, never multipart or base64 JSON.
For larger files, stream native bytes as shown below.
The [upload reference](https://www.assemblyai.com/docs/pre-recorded-audio/api-reference/files/upload) requires the transcription key to belong to the same project as the upload key.
The returned upload URL is an opaque provider asset locator, not a public browser download URL.

Named create accepts only the documented `https://cdn.assemblyai.com/upload/ASSET_ID` form with one bounded identifier segment.
It never accepts arbitrary external, presigned cloud-storage, localhost, credential-bearing or callback URLs.
The service does not fetch that URL; it passes the locator back to AssemblyAI, which checks access to the uploaded asset.
If a deployment returns a different upload URL form, this conservative named contract fails closed; use a separately reviewed native contract instead of rewriting or guessing the URL.
Do not infer storage region from the CDN hostname; use the correct regional upload and transcript endpoints consistently.
No webhook destination, URL authentication header or external downloader is exposed by the named input.

## Small-file job recipe

Attach all three operations to a definition such as `assemblyai` with the matching API origin.
Assume `audioBytes` is an authorized small recording loaded by the application.
A browser can convert it to canonical base64 without spreading an unbounded array:

```ts
const bytes = new Uint8Array(audioBytes);
if (bytes.byteLength > 1024 * 1024) throw new Error("Use native upload for larger recordings");
let binary = "";
for (const byte of bytes) binary += String.fromCharCode(byte);
const upload = await service.capability<{ upload_url: string }>(
  "assemblyai", "assemblyai.audio.upload", { audioBase64: btoa(binary) },
);
const submitted = await service.capability<{ id: string; status: string }>(
  "assemblyai", "assemblyai.transcripts.create", {
    uploadUrl: upload.upload_url,
    speechModels: ["assemblyai-stt-3-7"],
    audioEndAtMs: 60000,
    languageCode: "en",
    speakerLabels: true,
  },
);
const current = await service.capability("assemblyai", "assemblyai.transcripts.get", {
  transcriptId: submitted.id,
});
renderTranscription(current);
```

The model above is a current official example, not a permanent default or availability promise.
Select an explicitly supported prerecorded model for the account, language and region using the current [submit reference](https://www.assemblyai.com/docs/pre-recorded-audio/api-reference/transcripts/submit).
The operation uses current plural `speech_models`, not deprecated singular `speech_model`.
Omit `languageCode` to request automatic detection; language availability still follows the chosen model.
`audioEndAtMs` is an explicit position from the beginning of the recording, and optional `audioStartFromMs` must be smaller.
The local ten-minute endpoint bound is deliberate and does not imply the provider has a ten-minute maximum.
Only the selected interval is requested; the application must present that clipping choice clearly.
Submission may incur charges even if the response is lost, so do not blindly resubmit on uncertainty.
The operation performs one request and does not claim an idempotency key or automatic recovery.

## Native file stream upload

The existing SDK's native fetch forwards the request body and keeps redirects manual.
For a browser `File` selected by the user, a streaming-capable browser can send its bytes without a base64 JSON copy:

```ts
const response = await service.fetch("assemblyai", "/v2/upload", {
  method: "POST",
  headers: { "content-type": "application/octet-stream" },
  body: file.stream(),
  duplex: "half",
} as RequestInit);
if (!response.ok) throw new Error(`Upload failed: HTTP ${response.status}`);
const uploaded = await response.json() as { upload_url: string };
// Submit uploaded.upload_url through assemblyai.transcripts.create as above.
```

Streaming request-body support depends on the browser/host; sending the `File` directly as `body: file` is a replayable native alternative where appropriate.
The provider API key is attached by the service, not supplied in application code.
The native route returns the upstream status/body; check status before treating an upload as accepted.
The service's configured transport limits and timeouts still apply, independently of AssemblyAI's larger documented upload limits.
No body-stream test here claims a real file reached AssemblyAI or that a disconnected upload never consumed resources.
Realtime WebSocket transcription, temporary-token minting, redacted audio URLs and LLM processing are different products/contracts and are not installed by this package.

## Status, results and limits

The API statuses are `queued`, `processing`, `completed` and `error`.
A get invocation reads once and never polls, resubmits, follows a resource URL or deletes anything.
The caller controls polling cadence, cancellation and a bounded application deadline.
The [get reference](https://www.assemblyai.com/docs/pre-recorded-audio/api-reference/transcripts/get) documents rate limits per key/transcript pair and `Retry-After` behavior.
A 429 remains a normalized provider error with no automatic retry.
When the job remains pending at the application's deadline, retain the confirmed transcript ID for an explicit later read.

Outputs preserve ID/status, text, confidence, audio duration, detected language/confidence, chosen model evidence and timestamped words with optional speaker labels.
Word start/end positions are milliseconds; audio duration is seconds.
The local projection returns at most 100,000 text characters and 5,000 words, with explicit `textTruncated` and `wordsTruncated` flags.
These flags describe the returned projection, not upstream transcription completeness.
A completed transcript with missing/null text is rejected; an empty string can represent no recognized speech.
A failed transcription retains the confirmed job ID and `status: error` with stable `error.code: transcription-failed`.
Upstream free-form error text is omitted because it can echo URLs or submitted content; inspect private provider diagnostics through an authorized native path if needed.
Audio locators, callback secrets, arbitrary model outputs and generated download URLs are excluded from named results.

The shared bounded JSON decoder rejects responses above 8 MiB before local projection.
Large historical transcripts can therefore require separately bounded native retrieval/processing even when the caller wants only a short display.
HTTP errors, malformed envelopes and mismatched requested/returned transcript IDs fail closed.
No automatic retry, cross-region fallback or hidden second request occurs.
Upstream retention, deletion and project access remain AssemblyAI's policies; this package does not promise indefinite result storage or remove recordings after viewing.

## Verification

Five synthetic tests cover raw key placement and exact US/EU definitions, byte upload, clipped create, job/status/results, explicit truncation, URL/callback rejection, malformed results and one-call 429 behavior.
An actual Service SDK test verifies that native stream bodies and manual redirect behavior survive the SDK path.
No API key, live upload, transcript, private recording or chargeable job was used.
These checks establish request contracts and local behavior, not deployed model accuracy, regional residency compliance or account billing/retention settings.
