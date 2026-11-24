# Cohere v2 embeddings and reranking

The `cohereProvider` package provides `cohere.embeddings.create` and `cohere.documents.rerank` at the exact origin `https://api.cohere.com`.
The `cohere` template seals an independently obtained API key and sends Bearer authorization.
Shared ownership uses an operator's key/budget; a separately configured personal definition uses a viewer-supplied key.
No OAuth scope, subscription login reuse, key acquisition, vector-store write or remote document retrieval is included.
Every invocation makes one POST without retries and decodes at most 8 MiB JSON.
No live inference or real key was used for implementation verification.

| Operation | Path | Operator binding options |
| --- | --- | --- |
| `cohere.embeddings.create` | `/v2/embed` | model, expected dimensions, optional requestOutputDimension |
| `cohere.documents.rerank` | `/v2/rerank` | model, maxTokensPerDoc (1-4,096) |

The [official Embed v2 contract](https://docs.cohere.com/reference/embed) specifies typed float embeddings, the 96-text limit, input_type and truncate behavior.
Choose an actual supported model/dimension using the [Cohere model reference](https://docs.cohere.com/docs/cohere-embed), rather than inferring compatibility from a model name.
The binding requires the model and expected dimension; callers cannot override either in operation input.
requestOutputDimension defaults false and only sends output_dimension when explicitly enabled for a compatible model; an unsupported option is an upstream error rather than a silent fallback.
The package accepts text only, 1-96 texts, at most 20,000 characters each and 100,000 characters total.
These character bounds are local request limits, not a model token-count guarantee.
It sends embedding_types=["float"] and truncate=NONE, so the documented provider behavior for an over-context input is an error rather than requested truncation.
Returned vector count must equal input count, every vector must have the configured dimension and all values must be finite.
Vectors preserve the input text order; retain your own document IDs with that order.
Output requestedModel identifies the bound model sent in the request, not an independently attested provider-resolved version.

```ts
// Operator binds a supported model, its expected dimension and dimension-option support.
const documents = ["Revenue increased.","Headcount fell."];
const embeddings = await service.capability("cohere", "cohere.embeddings.create", {
  texts:documents,inputType:"search_document",
});
const ranked = await service.capability<{
  results:{index:number;relevance_score:number}[];
}>("cohere", "cohere.documents.rerank", {
  query:"What happened to revenue?",documents,topN:2,
});
render(ranked.results.map(r => ({text:documents[r.index],score:r.relevance_score})), embeddings);
```

For retrieval, embed stored documents with search_document and queries with search_query using the same model/version/dimension and compatible vector normalization/metric.
Classification and clustering are explicit alternative input types, not interchangeable query/document settings.
Changing an embedding model or dimension generally requires rebuilding the affected vector index; matching length alone does not establish compatible embedding spaces.
The package does not execute inference through a downstream vector store or automatically upsert vectors.

The [Rerank v2 reference](https://docs.cohere.com/reference/rerank) defines original-document zero-based indexes and scores.
This package accepts 1-100 supplied text documents, at most 20,000 characters per document and 100,000 total, plus a query of at most 8,000 characters.
topN is 1-100, defaults one and must not exceed the supplied document count.
The response must contain exactly topN distinct in-range indexes, preserving provider ranking order and scores.
Use each index to join to your original input list, not to a separately reordered list or a persistent database ID.
Scores are model relevance signals, not calibrated probabilities or a ratio scale for comparing query difficulty.
The provider automatically truncates long documents to max_tokens_per_doc; the operator-bound cap is explicit and does not mean the caller's full document was necessarily scored.
No relevant-span compression, file URL, tool, web search or executable document input is requested.

The [pricing/usage guide](https://docs.cohere.com/v2/docs/how-does-cohere-pricing-work) distinguishes embedded-token billing from rerank search-unit billing.
Output preserves meta.billed_units, meta.tokens, cached_tokens and warnings separately where supplied.
Billed input tokens/search units are not automatically equal to raw input token counts or a currency amount.
The package does not estimate dollar cost, enforce an account budget or acquire paid credits.
Provider key entitlements, rate limits and model context limits remain authoritative; HTTP errors/429, malformed vectors and bad rank indexes remain errors.
Treat supplied and returned text as untrusted data and do not interpret a relevance score as verified factual accuracy.

Fixture tests verify v2 paths, bound model/dimensions/token cap, request shapes, float vector cardinality, rerank identity mapping, separate billed/token metadata, bounds and failures.
They do not establish live model availability, key entitlement, exact account charges or inference quality.
