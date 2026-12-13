# Elasticsearch indexed-data reporting

The `elasticsearch` package supplies a bounded read-only REST subset for indexed business data and aggregations.
Its shared reporting implementation is also used by the separate OpenSearch package for the common documented subset; authentication and provider availability remain separate.

## Setup

Use `elasticsearch-api-key` with the encoded Elasticsearch API key as the static token value.
The supported header-prefix placement sends `Authorization: ApiKey <encoded-key>`.
This is the encoded REST key (base64 of key ID, colon and API secret), not an Elastic Cloud control-plane API key, key ID alone or unencoded secret.
Alternatively `elasticsearch-basic` accepts a static username/password on deployments configured for Basic authentication.
The [authentication documentation](https://www.elastic.co/docs/api/doc/elasticsearch/authentication) and [endpoint/key guide](https://www.elastic.co/docs/solutions/search/set-up/api-key-and-endpoints) establish these credentials and destination selection.
No key creation or administration workflow is exposed.

Both templates ship the reserved `https://tenant.invalid` placeholder.
Before supplying credentials, replace it with exactly one trusted Elasticsearch REST cluster origin, such as `https://cluster.example.invalid:9243`, and bind matching operation options `{ "clusterOrigin": "https://cluster.example.invalid:9243", "index": "sales-2026" }`.
Use the actual deployment endpoint, not Kibana or a Cloud console URL.
The operation requires a canonical HTTPS origin without a path, credentials, query or wildcard; an explicit port is supported.
The saved definition and router enforce the actual destination, so changing operation options does not grant a new host.
Private-network deployments remain subject to the service's operator-controlled private-host policy and network reachability.
The named index option accepts one concrete non-hidden index, data stream or alias without wildcards, commas, cross-cluster selectors or all-index routing.
A trusted alias may still resolve to several indexes and its operator controls that membership.
Use least-authority index permissions: search requires `read`, and field capabilities require the documented `view_index_metadata` or `read` authority.
The token remains the true permission boundary; an index option does not restrict native transport access to that index.

## Named operations

| Operation | Request | Purpose |
| --- | --- | --- |
| `elasticsearch.search` | `POST /{index}/_search` | Selected doc-value fields, hit metadata and explicit total-hit relation. |
| `elasticsearch.aggregations.query` | `POST /{index}/_search`, `size: 0` | Scalar metrics and optional bounded terms/date-histogram buckets. |
| `elasticsearch.fields.capabilities` | `GET /{index}/_field_caps` | Searchable/aggregatable types and per-index conflicts for explicit fields. |

The [Search API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-search) and [field capabilities API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-field-caps) are the source contracts.
The helper allows term, terms, exists and bounded range filters joined in a Boolean filter conjunction.
Term values and each terms-list entry must be a string, finite number or boolean.
A null value returns `invalid-request` before sending.
Search and aggregation range filters require at least one bound and accept at most one lower bound, `gt` or `gte`, and one upper bound, `lt` or `lte`.
Combining `gt` with `gte`, or `lt` with `lte`, in one filter returns `invalid-request` before sending.
Use separate range filters on the same field when both conditions must apply.
No arbitrary query DSL, query string, scripts, runtime mappings, templates or document writes are accepted.
Numeric term, terms and range filters return `invalid-request` before sending when JSON number handling would change the supplied integer value.
Use a string for an integer identifier that cannot survive number handling, such as `"9007199254740993"`.
Numeric values such as `9007199254740992` remain accepted, including equivalent decimal and exponent spellings.
If a client has already rounded a number before sending it, the service cannot recover the original identifier.
Each search runs with `_source: false`; optional `fields` become `docvalue_fields` and results are projected to those exact keys.
Doc-value fields must be supported by the mapping, typically keyword, numeric or date fields; nested/text fields and unmapped values may be absent.
No source document is returned by default, and field retrieval does not reconstruct the original JSON representation.

For example, call search with `{ "fields": ["category.keyword", "amount"], "filters": [{ "kind": "term", "field": "status", "value": "paid" }], "size": 100 }`.
The response contains `httpStatus`, `outcome`, `result` and nullable `nextSearchAfter`.
`result.hits.total.relation` remains `eq` or `gte`; `gte` is a lower bound, not an exact count.
`trackTotalHits` defaults to 10,000 and accepts true, false or a bounded threshold up to 100,000.
False may omit total hits; missing totals are not inferred from page size.
Local page size is 1-500.

To page forward, supply an explicit field/order `sort` and copy the final hit's `sort` values from `nextSearchAfter` into `searchAfter` with the same filters and sort.
The values array must have the same length as sort.
Use a unique doc-value field as the final tiebreaker; `_id` sorting is intentionally outside the named field shape.
The helper returns the last hit's sort values when available, without claiming that another page exists.
It never fetches the next page automatically and does not open a point-in-time or scroll context.
The [pagination documentation](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/paginate-search-results) explains why refreshes and concurrent writes can skip or repeat results without a PIT.
Use native PIT/search-after lifecycle with explicit cleanup when a consistent snapshot is required; no snapshot or full export is claimed by this helper.

## Aggregations and result quality

Supply 1-10 uniquely named metrics with kinds sum, avg, min, max or value_count and a mapped field.
Grouped reports return `invalid-request` before sending if a metric is named `key`, `key_as_string` or `doc_count`.
Terms reports also reject `doc_count_error_upper_bound`.
These names remain valid metrics when no bucket is supplied.
An optional terms bucket accepts a field and size 1-100; a date histogram accepts a field, day/week/month/quarter/year calendar interval, time zone and ordered ISO timestamp bounds spanning at most 90 days.
The bounds become histogram `hard_bounds` and restrict buckets; they are not a substitute for a document range filter when selecting the report's data.
For example, a terms report can use `{ "metrics": [{ "name": "revenue", "kind": "sum", "field": "amount" }], "bucket": { "kind": "terms", "field": "category.keyword", "size": 20 } }`.
The named bucket appears under `result.aggregations.buckets`; metrics use their requested names.
Native aggregation metadata, null metrics, bucket keys, doc-count error bounds and omitted-bucket counts are preserved.
Terms buckets are top values, not exhaustive distinct-value pagination; a successful query can still have approximate counts or omitted buckets.
No composite cursor, cardinality estimate, percentile or scripted metric workflow is claimed.

Search `timeoutMs` is bounded 100-30,000 ms and defaults to 10,000 ms; it is a provider query timeout rather than an overall network deadline.
`allowPartialResults` defaults true and is sent as `allow_partial_search_results`.
The helper marks `outcome: "partial"` for `timed_out`, failed shards or early termination, preserving confirmed rows/aggregations and shard counters.
Failure summaries retain safe type/index/shard metadata and omit raw reason text and stack traces.
Setting allow-partial false requests provider failure instead of partial shard results; it does not authorize an automatic retry.
Success describes the returned request outcome, not full dataset coverage or exact aggregation accuracy.

Field capabilities return partial when an index failure count, index failure summary or failed shard indicates incomplete mappings.
The result preserves `failed_indices` and safe failure summaries containing index names and failure types alongside confirmed field metadata.
Free-form failure reasons, nested causes and stack traces are omitted.
Responses without failure metadata remain supported.

## Errors, native access and evidence

HTTP errors remain explicit and preserve upstream status metadata; 429 uses `elasticsearch-rate-limited` with a valid Retry-After hint.
Malformed or unexpected successful JSON is `elasticsearch-invalid-response`.
Responses are bounded at 8 MiB by the shared reader; no request is automatically retried.
Native REST can access broader documented read APIs within the saved base and credential authority; those requests do not receive named input validation, projections or result normalization.
No cluster administration, credential administration, ingestion or mutation is a named workflow.
Returned document fields, search-after values and terms bucket keys reject integer numbers outside the safe integer range with `elasticsearch-invalid-response`, including exactly representable values above that range.
String-valued identities remain exact.
Metrics, document counts and approximation metadata keep their native numeric semantics.

`test/elasticsearch.test.ts` resolves the real package against a validated template using synthetic responses.
It checks filter DSL, selected-field projection, API-key and Basic placement, total-hit lower bounds, search-after values, partial timeout/shard data, aggregation approximation metadata, field conflicts, unsafe input rejection, exact host enforcement and single-attempt safe failures.
Run `node --test test/elasticsearch.test.ts` and `npm run typecheck`.
No live cluster, credentials, indexed data or permissions were used; server version/mapping compatibility remains deployment-specific.
