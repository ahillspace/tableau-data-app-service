# OpenRouter bounded inference

`openrouterProvider` provides `openrouter.chat.complete` and `openrouter.models.list` on the documented OpenRouter Chat Completions and Models APIs.
The shared `openrouter` preset uses a sealed OpenRouter API key in Authorization Bearer, with only exact completion and model-catalog endpoint bases.
No model provider credential, management API key, BYOK upload, account administration or automatic token acquisition is involved.
OpenRouter is a routing intermediary, so its privacy and cost behavior differs from a direct provider API even where the message shape resembles OpenAI.
This package implements the published OpenRouter contract and does not promise arbitrary OpenAI compatibility.

Bind up to 20 approved literal model IDs and one provider slug, using a full endpoint slug when endpoint-variant pinning is required.
App input selects only a model in that list and bounded system/user/assistant text messages; it cannot supply a routing policy, provider, host, tools, files, plugins, preset or fallback model list.
The profile rejects `openrouter/*` router models and colon variants such as `:online`, `:nitro`, `:floor` and `:free`.
Model aliases can still change upstream; use stable published IDs and review provider availability rather than treating an ID as immutable model weights.
The operator must verify the provider actually serves each selected model; catalog presence alone is not provider/account entitlement.
The request sets `provider.only` and `order` to that single slug, `allow_fallbacks:false`, `require_parameters:true`, `data_collection:deny` and `zdr:true`.
A base provider slug can cover its endpoint variants; use the documented full slug when that distinction matters.
No code retries a request, changes providers or relaxes privacy requirements when no route is available.
Account guardrails and routing settings can impose further constraints.

The operator fixes `maxCompletionTokens` from 16 to 8,192, default 1,024, and required prompt/completion price ceilings as decimal strings in USD per million tokens.
These map to `provider.max_price`, which filters routes rather than setting a total request-dollar budget.
Provider model context limits, hidden reasoning tokens and provider minimums still apply.
The helper accepts at most 32 messages, 20,000 characters each and 100,000 combined; character limits are not token counts.
It sends `max_completion_tokens`, nonstreaming text-only messages, `tool_choice:none` and no plugins.
Code generation is returned text and never executes.
No Responses API, tool loop, web search, reasoning trace output or remote content retrieval is implemented.

For `format:json_schema`, the operator supplies a strict named schema capped at 16,000 serialized characters.
Before inference, the helper reads the public model catalog and requires the selected model to advertise both `response_format` and `structured_outputs`.
The request also requires parameter support on the fixed provider, so unsupported routes fail rather than silently dropping the schema.
Model-level advertisement cannot prove that a particular provider currently accepts every schema keyword; provider validation remains authoritative.
Returned content is not parsed or locally schema-validated, so validate generated JSON before consequential use.
No arbitrary app-supplied schema is forwarded.

The output retains native generation ID/model/timestamp, a single choice, normalized and native finish reasons when supplied, and projected token/cost metadata.
`outcome:complete` requires a nonnull, nonrefused content response ending in `stop`; it does not mean factual or schema correctness.
`length`, filtering, refusal, tool-call termination and unknown/null reasons remain explicit partial outcomes.
A top-level HTTP 200 `error` becomes `outcome:error`, retaining a confirmed generation ID and safe numeric error code when supplied.
A choice-level error with returned text becomes `outcome:partial`; returned text and usage remain available, while raw error messages/metadata are discarded because they can contain prompts or provider details.
An error reason with no text is an error outcome, not an empty successful answer.
Absent usage/cost stays unknown and is never replaced with zero.

OpenRouter labels `usage.cost` as credits; the helper preserves that native number and does not relabel it as an invoice total or a cross-provider currency sum.
Model catalog prompt/completion prices are native decimal strings per token, distinct from the per-million route price ceilings.
The catalog is projected to approved model names, context/output limits, modalities, parameter support and prices, omitting descriptions and unrelated metadata.
Cached/reasoning token details and BYOK indicators are retained when supplied, without inventing missing billing details.
Historical generation-stat queries are not included, so this is not a billing reconciliation service.
Shared bounded HTTP errors preserve upstream HTTP status, including insufficient-credit failures, and 429/Retry-After without arbitrary raw error bodies.
Retry hints on non-429 errors are not interpreted by this package.
A timeout can follow billable work; replay is a separate caller decision and never automatic.

`data_collection:deny` and provider ZDR filtering do not replace OpenRouter account logging controls or constitute a residency guarantee.
This preset uses the global `openrouter.ai` host only; paid-plan EU/US regional routing requires its own reviewed destination binding and is not silently selected by a body option.
Review OpenRouter's own data collection/logging controls and the chosen provider's terms before sending sensitive source data.
Native access is separate authority and must preserve narrow endpoint/audience restrictions and spend limits.

Sources: [request, finish-reason, usage and cost contract](https://openrouter.ai/docs/api_reference/overview), [single-provider routing, no fallbacks, privacy, ZDR and price ceilings](https://openrouter.ai/docs/guides/routing/provider-selection), [schema capabilities](https://openrouter.ai/docs/guides/features/structured-outputs), [HTTP200/choice errors](https://openrouter.ai/docs/api_reference/errors-and-debugging), and [official OpenAPI](https://openrouter.ai/openapi.json).
`test/openrouter.test.ts` covers synthetic wire contracts, routing/privacy constraints, strict schema preflight, native price units, truncation, unknown usage and safe error/partial envelopes.
An anonymous GET of the public model catalog succeeded and its 473-model response passed this package's parser, returning the approved model projection.
No API key, private tenant, live inference or paid request was used.
