# GroqCloud inference

`groqProvider` supplies `groq.chat.complete` and `groq.models.list` using Groq's published Chat Completions and Models APIs.
The shared `groq` preset seals a Groq API key and places it in Authorization Bearer for only the two exact endpoint bases.
It is not an OpenAI credential or a claim that every OpenAI feature exists on Groq.
No Responses beta, Compound agents, built-in search/code execution, audio, batch/file storage or tool execution is implemented.
Code generation is ordinary returned text and is never run.

Bind an operator model allowlist from this profile's four verified text models: `llama-3.1-8b-instant`, `llama-3.3-70b-versatile`, `openai/gpt-oss-20b` and `openai/gpt-oss-120b`.
App input selects one approved model; it cannot change the host or request parameters beyond bounded text messages and format selection.
The operator fixes `maxCompletionTokens` from 1 to 8,192, default 1,024; model context/output limits and account model permissions remain authoritative.
Up to 32 system/user/assistant text messages are accepted, each at most 20,000 characters and at most 100,000 characters combined.
Character limits are not token estimates or a budget guarantee.
The request fixes `n:1`, `stream:false`, `tool_choice:none` and uses Groq's documented `max_completion_tokens` field.
No provider/model fallback or automatic retry occurs.

For structured output, bind `jsonSchema` with a name, schema and `strict:true`, then request `format:json_schema`.
This profile permits strict schema requests only on the two GPT-OSS models, a conservative subset of Groq's currently documented supported models.
All object properties must be required and object schemas must use `additionalProperties:false`; unsupported schemas still fail at the provider.
Schemas are operator-owned and capped at 16,000 serialized characters, not accepted from app input.
The helper returns native content without automatically parsing or locally validating generated JSON; validate it against the intended schema before consequential use.
A `complete:true` outcome means a nonnull, nonrefused response ended with `stop`; it is not a semantic correctness or schema-validation certificate.
`length`, tool/function-call reasons or other finish reasons remain visible and return `complete:false`.
No unexpected tool request is executed.

Native ID/model/creation time, single choice, refusal when supplied and token/timing usage are retained.
The helper does not invent invoice cost from tokens or attach a price schedule that can drift.
The model catalog returns only approved model metadata, including active/context/output limits when supplied, and is not proof of account entitlement.
The HTTP helper bounds responses and preserves HTTP errors and 429/Retry-After without echoing arbitrary provider error bodies.
Groq validation errors such as unsupported schema/model remain explicit HTTP failures; a timeout can follow billable work and must not be blindly replayed.

Groq documents no customer-input/output retention by default for synchronous inference, with reliability/abuse exceptions up to 30 days unless organizational ZDR controls are enabled.
Usage metadata is retained separately, and organizational data controls remain an operator responsibility.
This package does not claim that a request flag can establish ZDR or regional residency.
Native access is independent authority and should retain the preset's narrow endpoints and intended audiences.

Sources: [actual REST parameters and model routes](https://console.groq.com/docs/api-reference), [text generation](https://console.groq.com/docs/text-chat), [strict JSON model support and schema requirements](https://console.groq.com/docs/structured-outputs), [published finish-reason contract](https://github.com/groq/groq-python/blob/main/src/groq/types/chat/chat_completion.py), and [data controls](https://console.groq.com/docs/your-data).
`test/groq.test.ts` checks synthetic wire requests, allowlist/schema gates, truncation, usage, model mismatch, rate failures, metadata projection and preset validation.
No Groq key, live inference or paid request was used.
