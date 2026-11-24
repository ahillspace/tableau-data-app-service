# DeepL text translation

The `deepl` package provides ordered plain-text translation, current supported-language discovery and current-period usage reporting.
It uses a separately issued **DeepL API** key, not a consumer DeepL translator subscription login.
No request is retried automatically, and translation can consume billable characters.

## Free and Pro definitions

Choose `deepl-free` for `https://api-free.deepl.com` or `deepl-pro` for `https://api.deepl.com`.
Set the matching `options.apiOrigin` on each named binding.
The native router's exact definition allowlist prevents a binding from authorizing another endpoint.
The provider does not switch hosts after an authentication error or infer the subscription from a key suffix.
These templates cover the default Free/Pro endpoints; separately contracted regional endpoints require their own explicit definition and contract rather than a guessed hostname.
Seal the key through the service's normal credential setup.
It is placed only as `Authorization: DeepL-Auth-Key KEY` and is never sent as `auth_key` in URL/body parameters.
See [access and authentication](https://developers.deepl.com/docs/getting-started/auth).

Both templates default to shared ownership for a deliberately configured audience and key budget.
Every viewer then consumes that key's quota; this is not per-viewer DeepL identity or billing.
Personal ownership can isolate individually installed API keys.
Static keys do not refresh; the operator must replace a rotated or revoked key.
The empty OAuth scopes array does not grant more authority than the API key's actual permissions and account limits.

## Operations

| Operation | Request and output |
| --- | --- |
| `deepl.languages.list` | GET `/v3/languages?resource=translate_text`; stable language codes, source/target eligibility and feature status. |
| `deepl.usage.get` | GET `/v2/usage`; current-period account/key counts, limits and available product usage. |
| `deepl.text.translate` | POST `/v2/translate`; ordered translations, detected source language and available billed-character metadata. |

Language discovery uses the current [v3 Languages API](https://developers.deepl.com/docs/languages/using-the-languages-api), rather than hardcoding a language inventory or assuming every source code is also a target code.
It requests stable text-translation availability and does not opt into beta or externally provided features.
Use returned codes and feature facts to build the language picker; the translation API still validates actual language-pair availability.
Usage is near-real-time and can lag by minutes, so a usage read is not a reservation or an exact billing ledger.
The [usage reference](https://developers.deepl.com/api-reference/usage-and-quota/check-usage-and-limits) explains Free/Pro Classic versus newer Pro product/key breakdowns and large sentinel limits when no configured ceiling exists.
Configure cost control/key limits upstream when a hard spend ceiling is required.

## Translate a report annotation

Attach the operations to a definition such as `deepl-api`.
Call the existing Service SDK:

```ts
const translated = await service.capability<{
  translations: { text: string; detected_source_language: string; billed_characters?: number }[];
}>("deepl-api", "deepl.text.translate", {
  text: ["Revenue increased by 12%.", "Figures exclude refunds."],
  targetLanguage: "DE",
  sourceLanguage: "EN",
  context: "Short explanatory annotations in a monthly revenue dashboard.",
  formality: "prefer_more",
  preserveFormatting: true,
});
for (const item of translated.translations) renderText(item.text);
```

Text entries remain ordered and independently translated; they do not share context implicitly.
Omit `sourceLanguage` to request upstream language detection.
The optional common `context` influences translation but is not itself translated; DeepL documents that its characters are not billed.
This package allows 1-50 nonempty text entries as a local batch bound and always requests `show_billed_characters`.
It checks the complete serialized JSON body's UTF-8 size before sending and rejects requests above the documented 128 KiB ceiling.
Character count, Unicode code points and UTF-8 bytes are different measures.
A returned translation-count mismatch is an invalid response, not a partial successful batch.
The [text translation reference](https://developers.deepl.com/api-reference/translate/request-translation) defines formality, formatting, context and billing fields.

The named operation handles plain text and does not enable HTML/XML tag processing, custom instructions, glossaries or translation-memory side effects.
Render output as text; a translated string is not trusted executable HTML.
Use native `service.fetch` against the same configured endpoint for other documented API features with their own input/response validation.
Document uploads require multipart transport and a separate document lifecycle; they are not text batches or installed named operations here.
HTTP429, quota status456, malformed/oversized JSON and authorization failures produce normalized provider errors with no retry or hidden host fallback.
A failed or lost response does not prove that submitted translation consumed no characters.

## Verification

Five synthetic tests cover both credential placements, current v3 discovery, usage breakdowns, ordered JSON translation, billed metadata, UTF-8 request bounds and one-call HTTP429/456 handling.
Biome and TypeScript checks validate the implementation locally.
No key, live translation, account usage or chargeable request was accessed.
This establishes protocol behavior, not translation quality, language-pair availability, plan eligibility or an account's live quota.
