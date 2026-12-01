# Prometheus fixed metric reports

`prometheusProvider` exposes `prometheus.query.instant` and `prometheus.query.range`.
Use `prometheus-basic` for an authenticated server/gateway or `prometheus-bearer` only when the selected gateway explicitly accepts bearer tokens.
Prometheus documents built-in Basic authentication; this package does not claim built-in arbitrary bearer-token validation.
See [Prometheus Basic authentication](https://prometheus.io/docs/guides/basic-auth/).
The connection engine places credentials in Authorization headers, never query strings or expressions.

Replace the reserved template destination `https://tenant.invalid/api/v1` with one exact trusted HTTPS server API base, and bind that identical `apiBase` in operation settings.
Reverse-proxy prefixes are permitted when the base still ends in `/api/v1`.
Credentials, wildcard hosts, query strings, fragments and URL user information are rejected.
For private-network deployments, configure the service's destination/network policy explicitly; the template does not bypass that boundary.

Configure `queries` as a bounded list of `{id, expression}` and select permitted output `allowedLabels`.
The default query list is empty, so no report executes until an operator supplies reviewed PromQL.
For example, bind `{id: "availability", expression: "up"}` or an aggregate such as `sum by (job) (rate(http_requests_total[5m]))`.
Expressions are sent unchanged with no viewer interpolation; arbitrary label matchers, PromQL or request paths cannot be supplied by report inputs.
Operators must review expression lookback, offset, subqueries, computational cost and label sensitivity separately from the outer evaluation bounds.
A bounded evaluation window does not bound all history scanned by an operator-provided expression.

Instant input is `{queryId, time}`, using Unix seconds and optional fractional seconds.
Range input is `{queryId, start, end, step}` with numeric Unix seconds and a step in seconds.
The ordered window is limited locally to seven days, steps to 1-86,400 seconds, and evaluation points to 11,000 per series.
Requests use the documented POST form encoding at `/query` or `/query_range`, a ten-second query timeout and a 1,000-series limit.
Prometheus's configured server timeout may impose a stricter bound.
These paths and semantics follow the stable [HTTP API](https://prometheus.io/docs/prometheus/latest/querying/api/).

Responses preserve matrix/vector label sets and timestamp/value tuples, and instant scalar tuples.
Floating-point sample values remain strings, including NaN and signed infinities, so JSON coercion does not silently change them into null or zero.
String results and native-histogram samples are explicitly outside this named contract; they fail rather than being partially dropped.
Responses are bounded to 1,000 series, 11,000 samples per series, 100,000 total samples and 8 MiB JSON.
Only allowedLabels are returned, with `__name__` as the default.
Configure the grouping labels needed to distinguish series; removing a label does not merge or aggregate the corresponding series.

Provider warnings cause outcome partial and retain successful samples.
Warning/info counts are retained, while raw annotation and error messages are omitted because they may include query text or sensitive label values.
A 400/422/503 error envelope retains its HTTP status, a known safe errorType and any validated partial samples.
Missing successful data, unexpected result types and malformed samples fail explicitly.
HTTP 429 preserves a numeric Retry-After hint without replaying the request.
An empty successful vector/matrix remains empty, without inventing missing series or zero values.
A full series bound sets seriesLimitReached; this is not a continuation token.

No series discovery, scrape targets, configuration, federation, rules, ingestion, deletion or administrative API is exposed as a named operation.
The definition audience can submit native PromQL at the configured API base beyond the approved expressions and output labels.
Use a server or gateway that limits the credential to the intended data and API paths, and select sites trusted with that access.
No automatic retries, polling, paging or remote data exports occur.

`test/prometheus.test.ts` contains seven synthetic real-template tests covering Basic/bearer presets, instant/range requests, fixed queries, server binding, label projection, special float strings, warnings/errors and bounds.
No live metrics server, credential exchange or tenant query was exercised.
