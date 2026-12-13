# OpenSearch indexed-data reporting

The separate `opensearch` package implements a narrow common REST reporting subset using the same local schema/wire primitives as Elasticsearch.
It does not claim Elasticsearch-specific authentication, managed-service signing or identical availability across versions.

## Setup and credential boundary

Use `opensearch-basic` with a static username/password on an OpenSearch deployment configured for HTTP Basic authentication.
The [Basic authentication guide](https://docs.opensearch.org/latest/security/authentication-backends/basic-authc/) and [communication guide](https://docs.opensearch.org/latest/getting-started/communicate/) document the Security plugin route.
Alternatively use `opensearch-jwt` with an already issued JWT on a deployment whose Security plugin explicitly enables the JWT authentication backend.
It sends `Authorization: Bearer <JWT>` as documented in the [JWT guide](https://docs.opensearch.org/latest/security/authentication-backends/jwt/).
The static template does not acquire or refresh a JWT, map roles, configure a backend or treat an arbitrary OAuth token as a supported OpenSearch credential.
No Elasticsearch ApiKey header is supplied for OpenSearch.

Both templates ship only `https://tenant.invalid`.
Before entering credentials, replace this reserved placeholder with the exact trusted HTTPS REST cluster origin and bind the same `clusterOrigin` operation option.
For example, save `https://search.example.invalid:9200` and configure `{ "clusterOrigin": "https://search.example.invalid:9200", "index": "sales-2026" }` using your actual host/index.
An explicit port is supported, while paths, user information, query strings and wildcard origins are rejected.
This is the REST endpoint, not OpenSearch Dashboards on its separate port or a cloud console.
The router enforces the saved destination, so options cannot grant another host.
Private clusters require operator-approved private-host configuration and reachable networking.
The named index option binds one non-hidden concrete index, data stream or alias, rejecting wildcards, all-index requests, comma lists and cross-cluster selectors.
Alias membership is controlled by the cluster operator and can span indexes.
Native requests remain governed by the full saved origin and credential permissions, rather than this named-operation index option.

Use roles restricted to the intended indexes and appropriate document/field visibility.
The [permission reference](https://docs.opensearch.org/latest/security/access-control/permissions/) identifies search permissions and `indices:data/read/field_caps` / `indices:data/read/field_caps*` for field capabilities.
The [authorization guide](https://docs.opensearch.org/latest/security/access-control/authorization-basics/) distinguishes index, document, field and Dashboards tenant permissions.
A Dashboards tenant permission does not grant index read access.

These templates do not implement AWS Signature Version 4.
Amazon OpenSearch Service domains requiring IAM-signed requests, and OpenSearch Serverless configurations requiring AWS signing, are not supported by these credential routes.
A managed domain is usable with Basic only when its configured access policy and internal-user fine-grained access control allow that route.
The [AWS fine-grained access control guide](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/fgac.html) explicitly distinguishes signed IAM requests from Basic authentication and warns about incompatible access policies.
Do not substitute an AWS access key, secret or session token into a Basic/JWT field.

## Named workflows

| Operation | REST request | Result |
| --- | --- | --- |
| `opensearch.search` | `POST /{index}/_search` | Selected doc-value fields and hit metadata, total-hit relation and search-after values. |
| `opensearch.aggregations.query` | `POST /{index}/_search` with size zero | Scalar metrics, optional terms/date-histogram buckets and native approximation metadata. |
| `opensearch.fields.capabilities` | `GET /{index}/_field_caps` | Field types, searchable/aggregatable flags and per-index conflicts. |

The [Search API](https://docs.opensearch.org/latest/api-reference/search-apis/search/) and [field capabilities API](https://docs.opensearch.org/latest/api-reference/search-apis/field-caps/) document these routes and parameters.
The helper supports explicit term, terms, range and exists filters joined as Boolean filter conditions.
Term values and each terms-list entry must be a string, finite number or boolean.
A null value returns `invalid-request` before sending.
Search and aggregation range filters require at least one bound and accept at most one lower bound, `gt` or `gte`, and one upper bound, `lt` or `lte`.
Combining `gt` with `gte`, or `lt` with `lte`, in one filter returns `invalid-request` before sending.
Use separate range filters on the same field when both conditions must apply.
Raw DSL, scripts, runtime mappings, search templates, ingest and mutation requests are not named inputs.
Numeric term, terms and range filters return `invalid-request` before sending when JSON number handling would change the supplied integer value.
Use a string for an integer identifier that cannot survive number handling, such as `"9007199254740993"`.
Numeric values such as `9007199254740992` remain accepted, including equivalent decimal and exponent spellings.
If a client has already rounded a number before sending it, the service cannot recover the original identifier.
Search size is bounded 1-500, default 100.
`_source` is always false and optional `fields` are requested as exact `docvalue_fields`; only those field keys are exposed in each hit.
Mappings and field permissions determine availability; doc values are suited to keyword, numeric and date reporting rather than reconstructing full text/source documents.
For example, query `{ "fields": ["amount", "category.keyword"], "filters": [{ "kind": "range", "field": "amount", "gte": 1 }], "size": 100 }`.

Results retain native hit IDs/indexes, optional score/sort fields and the `eq` or `gte` total-hit relation.
A `gte` value is a lower bound, not an exact count.
`trackTotalHits` accepts true, false or a bounded integer threshold up to 100,000 and defaults to 10,000.
False can omit totals; neither page size nor missing totals imply an exact count.

For forward continuation, set a field/order `sort`, then copy `nextSearchAfter` into `searchAfter` with unchanged filters/sort.
The arrays must have the same length and a unique doc-value field should be the last tiebreaker.
The helper returns the final hit's sort values when available, without asserting that another page exists or automatically fetching it.
It does not open a scroll or point-in-time context.
The [pagination guide](https://docs.opensearch.org/latest/search-plugins/searching-data/paginate/) recommends PIT with search_after for stable deep pagination and explains that plain search_after can change during concurrent writes.
Use a native lifecycle with explicit PIT cleanup when a snapshot is required; this helper does not claim consistent full export.
OpenSearch's PIT endpoints differ from Elasticsearch's, which is another reason no shared PIT lifecycle is implied.

## Aggregations and partial results

Supply 1-10 uniquely named metrics with kinds sum, avg, min, max or value_count on mapped fields.
Grouped reports return `invalid-request` before sending if a metric is named `key`, `key_as_string` or `doc_count`.
Terms reports also reject `doc_count_error_upper_bound`.
These names remain valid metrics when no bucket is supplied.
Optional terms buckets have size 1-100 and expose top values rather than exhaustive distinct-value pagination.
Optional date histograms use calendar day/week/month/quarter/year intervals, time zones and ISO bounds of at most 90 days.
Histogram bounds become `hard_bounds`, restricting emitted buckets; use a separate range filter when the report must constrain matching documents.
The [date histogram reference](https://docs.opensearch.org/latest/aggregations/bucket/date-histogram/) documents bucket rounding and hard bounds.
The response preserves native aggregation objects, null metrics, omitted-bucket counts and document-count error bounds.
No exactness claim is inferred from an HTTP success, and no composite cursor or scripted metric is supplied.

Output contains `httpStatus`, `outcome`, native/projected `result` and nullable `nextSearchAfter` for searches.
A timeout, failed shard, unavailable shard or early termination sets `outcome` to partial while preserving confirmed rows and aggregations.
A successful shard count below the total indicates incomplete coverage even when the failed count is zero.
Intentionally skipped shards are already included in the successful count and do not make a report partial.
Safe shard failure type/index/shard metadata remains, while free-form failure reasons and stack traces are omitted.
`allowPartialResults` defaults true; false requests provider failure instead of partial shard results.
`timeoutMs` defaults 10,000 and is bounded 100-30,000 ms; this provider search timeout is not an overall request deadline.
Field capabilities also expose optional shard evidence and mark failed shards partial.
A successful request does not establish full index coverage, aggregation exactness or deployment permissions.

## Errors, native access and verification

HTTP 429 becomes `opensearch-rate-limited` with a valid Retry-After hint; other HTTP failures retain upstream status metadata through safe errors.
Malformed or unexpected successful JSON is `opensearch-invalid-response`.
The shared JSON reader limits responses to 8 MiB and never retries.
Native REST offers broader documented reads under the saved origin and credential authority; they do not receive named shape restrictions or projections.
No administration, credential changes, indexing, deletion or AWS signing capability is claimed.
Returned document fields, search-after values and terms bucket keys reject integer numbers outside the safe integer range with `opensearch-invalid-response`, including exactly representable values above that range.
String-valued identities remain exact.
Metrics, document counts and approximation metadata keep their native numeric semantics.

`test/opensearch.test.ts` resolves all three operations through the real registered package and validated template against synthetic responses.
It checks generated DSL, field projection, total-hit relation, search-after values, partial shard/timeout behavior, aggregate approximation metadata, field conflicts, invalid inputs, exact destinations, Basic and JWT placement, and safe single-attempt failures.
Run `node --test test/opensearch.test.ts` and `npm run typecheck`.
No live cluster, credentials, private documents, cloud authentication or deployment-version compatibility was tested.
