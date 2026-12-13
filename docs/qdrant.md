# Qdrant semantic lookup

The `qdrant` package provides six collection/point operations for dense-vector lookup, retrieval, counting and explicitly enabled upsert.
It connects to one Qdrant database cluster over REST, not the separate Cloud management API, console session, gRPC or Cloud inference service.
Each invocation makes one upstream request with no automatic retry, embedding generation or hidden verification loop.

## Bind an exact database cluster

Replace `https://cluster.invalid:6333` with the operator-verified HTTPS cluster origin and configured REST port before saving.
Managed Cloud examples use port 6333 for REST; gRPC commonly uses a different port and is not this HTTP contract.
Set the same `options.clusterOrigin` in every binding.
Custom/self-hosted HTTPS origins are allowed only through their own exact configured definition; there is no cluster wildcard or automatic host discovery.
The native router's exact allowlist remains authoritative even if options contain another syntactically valid origin.
Private clusters require separately approved network/private-host configuration.
No operation follows a URL from a collection, payload, management response or query result.

Seal a **database API key** in the `api-key` header.
It is distinct from a Cloud Management Key, which uses another authority/scheme, and from console SSO.
Use a read-only key restricted to the intended collections for lookup wherever available, and separate write credentials when practical.
The official [database authentication guide](https://qdrant.tech/documentation/cloud/authentication/) explains those credential boundaries and collection restrictions.
The shared template deliberately uses one upstream key for its configured audience, not each viewer's own cluster identity.
Personal ownership can isolate separately installed keys but does not create OAuth.
Static keys do not refresh; rotate/revoke them upstream and replace the sealed credential through the normal setup flow.
The empty OAuth scopes array grants no collection permission.

Collection operations other than list require fixed `options.collection`, `options.dimension` and optional `options.vectorName`.
Set `vectorName` for a named dense-vector slot and omit it for a single unnamed dense-vector collection.
Discover the collection's actual vector size/distance first and use compatible embeddings.
These options select resources but are not substitutes for upstream collection permissions.
Collection listing can reveal other collection names visible to the key, so attach it only to an appropriate discovery audience.

## Six operations

| Operation | Request |
| --- | --- |
| `qdrant.collections.list` | GET `/collections` |
| `qdrant.collections.get` | GET `/collections/{collection}` |
| `qdrant.points.count` | POST `/collections/{collection}/points/count?timeout=30` |
| `qdrant.points.query` | POST `/collections/{collection}/points/query?timeout=30` |
| `qdrant.points.get` | POST `/collections/{collection}/points?timeout=30` |
| `qdrant.points.upsert` | PUT `/collections/{collection}/points?wait=true&timeout=30`, default disabled |

The implementation follows the current [versioned REST reference](https://api.qdrant.tech/v-1-20-x/llms.txt), currently v1.20.x.
Qdrant does not use Pinecone-style date/version request headers; compatible route/feature availability follows the installed server version.
This package uses the universal dense-vector query route, not legacy `/points/search` or an inference document request.
See [query](https://api.qdrant.tech/v-1-20-x/api-reference/search/query-points), [retrieve](https://api.qdrant.tech/v-1-20-x/api-reference/points/get-points), [upsert](https://api.qdrant.tech/v-1-20-x/api-reference/points/upsert-points) and [collection details](https://api.qdrant.tech/v-1-20-x/api-reference/collections/get-collection).
There is no silent fallback to another route or server protocol.

Collection detail exposes status, counts and dense-vector config size/distance rather than treating an approximate count as a transactional inventory.
Count input explicitly chooses exact or approximate counting, default exact; exact counts can still be expensive.
Filter inputs use Qdrant's documented filter JSON and remain subject to server validation, payload indexes and strict-mode policies.
All submitted JSON bodies have a local 2 MiB bound; decoded responses use the shared 8 MiB bound.
No named list operation fabricates a point cursor; use a separately reviewed native scroll contract when an export is required.

## Explicit embedding companion

Use an embedding provider selected and configured by the application as a separate step, such as `gemini.content.embed`.
Index documents and query them with the same model/version, dimension and compatible normalization, using the model's documented document/query task types where applicable.
The configured Qdrant vector distance must match the embedding workflow.
The provider checks supplied array length against the operator-bound dimension before making a request.
It accepts numeric dense arrays only and rejects document/image/model inference objects.
Sparse vectors, multivectors, recommendation, prefetch/fusion and networked inference are outside this named contract.

```ts
const embedding = await service.capability<{ embedding: { values: number[] } }>(
  "embedding-provider", "gemini.content.embed", {
    model: "models/YOUR_EXPLICIT_EMBEDDING_MODEL",
    text: "How do I calculate retained revenue?",
    taskType: "RETRIEVAL_QUERY",
    outputDimensionality: 768,
  },
);
const matches = await service.capability("qdrant-reports", "qdrant.points.query", {
  values: embedding.embedding.values,
  limit: 10,
  payloadFields: ["label", "category"],
  filter: { must: [{ key: "category", match: { value: "finance" } }] },
});
renderMatches(matches);
```

Replace the model/dimension with a real supported choice and attach query with the matching collection/vector binding.
Embedding is an explicit separately billable API action, not a side effect of querying Qdrant.
Query `limit` is locally bounded to 1-100, default 10.
It never returns vectors and defaults to no payload; `payloadFields` explicitly selects at most 20 payload field names.
Returned scores are interpreted according to the collection's configured distance, not a universal probability threshold.
Optional `scoreThreshold` follows that upstream distance behavior.
Payloads and labels are untrusted data to render safely, not instructions to execute or URLs to fetch.

## Point IDs, opt-in writes and reconciliation

IDs are UUID strings or nonnegative integers representable exactly in JavaScript.
The named package intentionally rejects numeric uint64 values above `Number.MAX_SAFE_INTEGER`; do not round or stringify them as though numeric strings were valid UUID IDs.
Use UUIDs for new application records when a larger ID space is needed.
Point retrieval accepts 1-100 unique IDs and returns requested IDs, observed points and missing IDs.
UUID uniqueness and reconciliation ignore hexadecimal letter case, while `requestedIds`, `submittedIds` and `missingIds` retain caller spellings.
It can return payload/vector data only when explicitly requested; named-vector retrieval requests only the configured vector slot.
Missing points are observations under the cluster's read/consistency behavior, not proof that an uncertain prior write never happened.
Returned unrelated/duplicate IDs fail instead of being silently accepted.

Upsert requires operator `allowWrites: true` in its binding options and a key with write authority.
The default is disabled and fails before upstream.
Browser input cannot enable writes, change collection or bypass dimension validation.
Upsert overwrites existing points with the same caller-selected IDs, including the supplied vector/payload contract.
The local batch bound is 100 unique points.
Use stable IDs and retain the submitted set when a response is lost.

```ts
const submitted = await service.capability("qdrant-writer", "qdrant.points.upsert", {
  points: [{ id: "12345678-1234-4234-8234-123456789abc", values: documentEmbedding,
    payload: { label: "Retained revenue", category: "finance" } }],
});
const observed = await service.capability("qdrant-writer", "qdrant.points.get", {
  ids: submitted.submittedIds, withPayload: true, withVector: false,
});
```

The package sends `wait=true` and preserves actual `result.operation_id` and `result.status`.
`completed` reports the upstream operation's completion; `acknowledged` means queued rather than confirmed applied, and `wait_timeout` remains an incomplete wait outcome.
It never converts those latter statuses into completed or invents per-ID verification from an operation acknowledgement.
`submittedIds` records caller IDs, not an additional verified read.
The [point-management guide](https://qdrant.tech/documentation/manage-data/points/) describes acknowledgement versus waiting semantics.
An HTTP timeout or lost response can leave an applied operation; reconcile IDs through an explicit read before deciding on replay.
No automatic retry, deletion or collection mutation is installed here.

## Failures and native extensions

Success envelopes require upstream `status: ok` and the expected typed result.
HTTP failures, 429, malformed/oversized JSON and invalid response shapes become normalized provider errors with no hidden second call.
The timeout query bounds the server request setting but does not prove a disconnected request was cancelled or never applied.
Read consistency/distributed replication behavior follows the actual cluster and defaults; this package does not claim a cross-request transaction.
Use native `service.fetch` against the same configured cluster for separately reviewed scroll/export, payload-index or advanced query contracts.
Cloud provisioning/management, key creation, snapshots, inference and arbitrary external-resource workflows require separate authority and are not named capabilities here.

## Verification

Five synthetic tests capture all six routes, database key placement, named-vector selection, dense payloads, dimensions, default write blocking and `wait=true` outcomes.
They cover fetch reconciliation, ID limits, forbidden inference objects, malformed responses and one-call HTTP429 behavior.
No private cluster, API key, embedding inference, point write or billable query was used.
The tests establish local contracts rather than deployed server compatibility, cluster consistency timing, vector relevance or upstream access grants.
