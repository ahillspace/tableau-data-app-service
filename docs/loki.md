# Loki aggregate metric reporting

`lokiProvider` exports `loki.metrics.instant` and `loki.metrics.range`.
These run operator-fixed aggregate LogQL reports and return numeric metric data, without raw log streams.
Use `loki-basic` or `loki-bearer` only with a gateway configured to accept that authentication mechanism.
Loki itself does not include authentication; Grafana Cloud and self-managed proxies may use different credentials and routing.
See [Loki authentication](https://grafana.com/docs/loki/latest/operations/authentication/).
The service retains credentials and places them in Authorization headers, never URL parameters or LogQL expressions.

Replace `https://tenant.invalid/loki/api/v1` in the connection definition with one exact trusted HTTPS API base and bind identical apiBase settings.
Reverse-proxy prefixes are permitted before `/loki/api/v1`.
No query string, wildcard, user information or fragment is allowed in that base.
Private-network deployments still require the service's explicit destination/network policy.

Bind reviewed `{id, expression}` entries in queries; defaults deny every report.
Named expressions must start with a supported metric aggregation/range function, such as `sum(rate({service_name="api"}[5m]))` or `count_over_time({service_name="api"}[5m])`.
This boundary is deliberately narrower than all LogQL syntax and is not a full parser.
Operators must review the full fixed expression, nested range/offset cost and sensitivity before enabling it.
Viewers supply only the query ID and bounded evaluation times, without template substitution, selectors, log-line filters or arbitrary LogQL.
If a backend returns a streams result despite the configured metric expression, the operation fails without returning any log lines.

Optional tenantId settings supply one fixed `X-Scope-OrgID` header for deployments that require it.
Cross-tenant `|` values and dot/dot-dot IDs are rejected.
The header selects an existing tenant context; it is not an authentication credential or independent grant.
A proxy must authenticate and authorize that tenant, and Grafana Cloud routing may already derive it from credentials.
Do not configure an extra header blindly when the operator gateway requires a different model.

Instant input is `{queryId, time}` in Unix seconds; range input is `{queryId, start, end, step}` in Unix seconds with step seconds.
The outer ordered window is limited to seven days, steps to 1-86,400 seconds and evaluation points to 11,000 per series.
Requests use GET `/query` or `/query_range` and encode timestamps as RFC3339 to avoid Loki's integer-nanosecond ambiguity.
No credentials are in those URLs.
Metric range step is not the raw-log interval or log-line limit, and Loki's own query timeout/resource limits still apply.
See the [official Loki HTTP API](https://grafana.com/docs/loki/latest/reference/loki-http-api/).

Results retain float matrix/vector timestamp/value tuples; NaN and signed infinities stay strings.
Only operator-approved output label names are returned; default labels permit only `__name__`.
Configure grouping labels needed to distinguish returned series, because projecting labels does not merge series.
Backend execution stats and other unrequested fields are omitted.
Bounds are 1,000 series, 11,000 points per series, 100,000 samples total and 8 MiB JSON.
A full series bound sets seriesLimitReached but does not establish a provider cursor or complete query coverage.
The package does not send a log-line limit for metric queries.

Shared metric-envelope handling preserves validated partial data, safe error types and HTTP status when an error envelope is available.
Warnings become outcome partial with warningCount; raw warning/error text is omitted to avoid leaking label values or expressions.
A non-JSON backend error fails explicitly without returning raw text as data.
Empty successful metrics are preserved without implying that missing intervals had zero activity.
HTTP 429 does not trigger automatic replay.

No log stream retrieval, tailing, push, deletion, rules, ring, status/configuration or other administrative operation is implemented.
Native requests at the bound base remain subject to actual gateway authority and service policy, so restrict them separately when only fixed reports should be available.
The package does not export data or contact recipients outside the configured server.

`test/loki.test.ts` has seven synthetic real-template tests covering Basic/bearer presets, fixed tenant/query custody, RFC3339 timestamps, matrix/vector projection, partial/error outcomes, raw-stream rejection and bounds.
No actual Loki/Grafana Cloud tenant or metrics query was exercised.
