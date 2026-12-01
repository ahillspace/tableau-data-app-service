# Pinecone semantic lookup

The `pinecone` package provides seven operations for control-plane index discovery and dense-vector data-plane lookup, fetch, statistics and explicitly enabled upsert.
It does not generate embeddings, invoke integrated inference, create indexes/namespaces, delete vectors or run networked agents.
Each invocation makes one upstream request with no automatic retry or follow-up verification request.

## Separate control and index definitions

Use `pinecone-control` for the exact `https://api.pinecone.io` control plane.
Use `pinecone-index` for one operator-verified index host, replacing `https://index.invalid` before saving.
The named index operations require `options.indexOrigin` to equal that configured HTTPS index origin, plus a fixed `namespace` and positive `dimension`.
The dimension is an operator binding fact checked against every supplied vector, not inferred from an untrusted browser response.
The native router's exact allowlist prevents another otherwise valid Pinecone hostname from becoming authorized through binding options.
Control responses expose host metadata for operator discovery, but the provider never follows a returned host or changes a definition automatically.
Verify the intended project, index readiness, dimension, metric and host before installing the data-plane binding.
See [target an index](https://docs.pinecone.io/guides/indexes/target-an-index).

Both templates seal an API key as the `Api-Key` header and default to shared ownership with an explicit audience.
Use minimum project/index permissions for the intended reads and separate write authority where practical.
A shared key uses one upstream principal and project budget, not each viewer's Pinecone identity.
Static keys do not refresh; replace rotated/revoked keys through normal credential setup.
Neither an empty OAuth scopes array nor a namespace binding grants access beyond the actual key.
The namespace selects data scope but does not replace upstream authorization or application audience policy.

Requests pin `X-Pinecone-Api-Version: 2026-07`, the stable version identified by the current official [versioning guide](https://docs.pinecone.io/reference/api/versioning).
The current [published control](https://github.com/pinecone-io/pinecone-api/blob/main/2026-07/db_control_2026-07.oas.yaml) and [data OpenAPI](https://github.com/pinecone-io/pinecone-api/blob/main/2026-07/db_data_2026-07.oas.yaml) are the wire-contract sources.
The guide's version takes precedence over inferring a quarterly release from today's date.
The supported dense-vector endpoints are now labelled **Legacy Vectors API** in that version's reference; this package deliberately supports them rather than claiming the newer document/inference APIs have identical contracts.

## Operations

| Operation | Request |
| --- | --- |
| `pinecone.indexes.list` | GET control `/indexes` |
| `pinecone.indexes.get` | GET control `/indexes/{name}` |
| `pinecone.namespaces.list` | GET index `/namespaces`, one page |
| `pinecone.indexes.stats` | POST index `/describe_index_stats` |
| `pinecone.vectors.query` | POST index `/query` with an explicit dense vector |
| `pinecone.vectors.fetch` | GET index `/vectors/fetch` with repeated `ids` values |
| `pinecone.vectors.upsert` | POST index `/vectors/upsert`, disabled unless operator `allowWrites: true` |

Namespace listing uses input `limit` 1-100, default 50, and an opaque `paginationToken`; the response's `pagination.next` is the next scalar token.
Use the same index and query semantics while paging; the token is never a URL.
Namespace listing/statistics can expose inventory beyond the one fixed query namespace to keys authorized for the index.
Attach those discovery operations only to an audience intended to see that inventory.
Statistics are upstream count observations, not a transactional snapshot or immediate read-after-write proof.
See [namespace listing](https://docs.pinecone.io/reference/api/2026-07/data-plane/listnamespaces), [query](https://docs.pinecone.io/reference/api/2026-07/data-plane/query), [fetch](https://docs.pinecone.io/reference/api/2026-07/data-plane/fetch) and [upsert](https://docs.pinecone.io/reference/api/2026-07/data-plane/upsert).

## Choose embeddings explicitly

Generate document embeddings with a separately installed provider selected by the application, such as `gemini.content.embed`, or another supported embedding package.
Use the same embedding model/version, dimensionality and compatible normalization for indexing and querying.
For retrieval models, choose the documented document task when indexing and query task when searching.
Pinecone's bound dimension must match the embedding length, and its index metric must be suitable for that embedding model.
This provider neither calls a companion automatically nor converts text into vectors implicitly.
Embedding calls can have their own billing and privacy implications and must be an explicit application step.

For example, with a separately configured Gemini embedding definition and dense Pinecone index:

```ts
const embedded = await service.capability<{ embedding: { values: number[] } }>(
  "embedding-provider", "gemini.content.embed", {
    model: "models/YOUR_EXPLICIT_EMBEDDING_MODEL",
    text: "How is recurring revenue calculated?",
    taskType: "RETRIEVAL_QUERY",
    outputDimensionality: 768,
  },
);
const matches = await service.capability("pinecone-reports", "pinecone.vectors.query", {
  values: embedded.embedding.values,
  topK: 10,
  filter: { category: { $eq: "finance" } },
  includeMetadata: true,
});
renderMatches(matches);
```

Replace the embedding model and dimension with a real supported selection; the placeholder is not a model recommendation.
The query is bounded to `topK` 1-100 and always excludes returned vector values.
It can return requested metadata and usage; metadata is data to render safely, not executable instructions or authorization to fetch URLs.
Filters use Pinecone's documented metadata-filter language and remain subject to upstream validation.
The provider limits serialized JSON requests to 2 MiB and the shared JSON decoder limits decoded responses to 8 MiB.
It supports ordinary dense vectors and flat Pinecone metadata values, not sparse vectors, hybrid search, namespaces-as-alias administration or integrated document embeddings.

## Explicit write and reconciliation

Attach upsert only when the operator deliberately sets `allowWrites: true` in that binding's options and the key is authorized to write.
Default bindings fail before upstream with `operation-disabled`.
The gate is operator configuration, not browser input or an approval prompt that the provider bypasses.
Use stable caller-selected IDs so the application can reconcile uncertain outcomes through fetch.
An upsert can overwrite the vector/metadata at an existing ID.
Local batches contain at most 100 unique IDs and every vector must match the bound dimension.
The upstream response confirms only a count, so output `submittedIds` records what was sent rather than claiming those individual IDs were verified.
`outcome: acknowledged` means the returned count matched; `count-mismatch` retains both counts/IDs for explicit recovery.
A successful acknowledgement is not proof of immediate query visibility.

```ts
const written = await service.capability("pinecone-writer", "pinecone.vectors.upsert", {
  vectors: [{ id: "metric-recurring-revenue", values: documentEmbedding,
    metadata: { category: "finance", label: "Recurring revenue" } }],
});
const observed = await service.capability("pinecone-writer", "pinecone.vectors.fetch", {
  ids: written.submittedIds,
});
```

Fetch supports 1-100 unique IDs and returns requested IDs, observed vectors and missing IDs.
It rejects unrelated IDs or a returned map key that disagrees with the record ID.
A missing ID is an observation under the provider's consistency behavior, not proof an earlier upsert never happened.
On a lost write response, retain the IDs you submitted and reconcile before any deliberate replay.
The package does not automatically retry a chargeable operation or overwrite data in a recovery loop.
Native `service.fetch` remains available for separately reviewed Pinecone formats/features on the same allowlisted host.

## Verification

Synthetic tests cover all seven operations, key/version headers, control/data-plane routing, namespace tokens, repeated fetch IDs, dimension checks, default write blocking and count-mismatch evidence.
The fetch tests check the published record schema, preserve requested IDs that match JavaScript property names, and reject unrelated records.
Other cases cover missing IDs, malformed responses and a single request on HTTP 429.
Biome and TypeScript pass locally.
No key, live index, inference call, vector write or billable lookup was used.
This establishes local contracts, not upstream permissions, embedding quality, consistency timing or deployed index readiness.
