# Google Cloud Monitoring reporting

`googleCloudMonitoringProvider` supplies two read-only Cloud Monitoring v3 operations for one operator-approved Cloud project and metric type.
Use `google-cloud-monitoring-service-account` for the existing shared Google JWT-bearer machine connection, or `google-cloud-monitoring-oauth` for a personally authorized Google account.
Both presets use only `https://www.googleapis.com/auth/monitoring.read` and the fixed `https://monitoring.googleapis.com/v3/projects` API base.
Enable the Monitoring API and grant the principal the required metric-descriptor/time-series read permissions, such as the appropriate Monitoring Viewer role, in the approved project.
OAuth scopes and a valid token do not replace Cloud IAM or make another project's metrics authorized.
The service-account preset uses the existing sealed JSON import for private key, issuer email and key ID, signs RS256 assertions for `https://oauth2.googleapis.com/token` and uses returned access expiry.
The delegated preset uses the existing Google authorization-code/S256 PKCE flow with offline refresh, not a new authentication protocol.
No service-account impersonation, Workspace domain delegation, metadata-server credential lookup or live token exchange was performed.

Bind `projectId`, `metricType`, optional `resourceType` and all aggregation settings in operator options.
A project ID must be its literal validated identifier, not a URL, organization/folder path or arbitrary query fragment.
The helper fixes the request path to that project's `metricDescriptors` or `timeSeries` collection.
Caller input cannot replace the metric, project, resource filter, aligner, reducer or label projection.
The series filter explicitly adds `project = "<approved project>"` because a metrics scope can otherwise expose metrics from other monitored projects.
Native definition routing and audiences remain independent authority controls; restrict IAM/native permissions if the underlying principal can read multiple projects.

`google-cloud-monitoring.metric-descriptors.list` requests the exact configured metric type and returns one metadata page: metric kind, value type, units, label descriptors, sampling period and ingestion delay where provided.
It does not enumerate every descriptor in the project or create/delete metrics.
`google-cloud-monitoring.time-series.list` uses the same exact metric/project filter with optional fixed resource type and explicit `view=FULL`.
Input is an increasing interval of at most 24 hours, a bounded `pageSize` and optional opaque `pageToken`.
The response preserves native intervals, units, metric kind/value type, point order and `nextPageToken` without inventing a cursor or traversing another page.
Monitoring currently returns points in reverse time order; callers should sort explicitly for ascending charts.

Alignment period is fixed by the operator to 60-86,400 seconds, default 300, with a narrow documented aligner subset.
The default is `ALIGN_MEAN`; counter, Boolean and distribution metrics can require a different compatible aligner, so inspect the descriptor and configure it deliberately.
Optional cross-series reduction and group-by fields are also fixed in the binding.
Google enforces valid metric-kind/value-type/aligner/reducer combinations; the helper does not silently substitute another statistic when configuration is invalid.
Alignment or reduction can change the output value type, metric kind and unit, so the returned native fields remain authoritative rather than being copied from the input descriptor.
Rate values are not raw cumulative counts, and means/percentiles are not generally additive across series or pages.

In FULL view, the provider's `pageSize` counts data points across returned series, not time-series objects.
The helper accepts 1-500 points per request and enforces that aggregate point ceiling, with a local 500-series ceiling as well.
Descriptor pages accept 1-100 entries.
There is no claim that a single bounded page covers every series or the whole requested interval.
Repeated page tokens, wrong descriptor/metric/project/resource identities, oversized pages and type/value mismatches fail explicitly.
An empty page is not proof of healthy infrastructure: absent samples, metric retention and ingestion delay can all affect results.
Use descriptor sampling/ingestion metadata and provider quotas when choosing a report interval; the package does not poll or compensate for missing samples.

Native INT64 values and histogram bucket counts remain decimal strings, preserving precision beyond JavaScript's safe integer range.
BOOL, DOUBLE, STRING and DISTRIBUTION remain distinct one-of value representations; doubles must be finite and value payloads must match the returned value type.
Distribution projections retain count, mean/deviation/range and bounded bucket definitions/counts, while exemplars and trace attachments are omitted.
Histogram arrays exceeding the local bucket bound fail rather than being truncated.
The helper does not convert histograms to scalar means, recompute percentiles or silently flatten them into an incompatible chart type.
STRING values and operator-approved metric/resource labels may contain application-specific data; choose the metric and label allowlist accordingly.
By default all metric label values are omitted and only project/zone resource labels are retained.
Descriptor label definitions remain metadata, while arbitrary label values, trace exemplars and descriptions are not expanded.

Partial execution errors produce `outcome: partial` and a safe `executionErrorCount`, with confirmed projected series retained and raw status messages omitted.
HTTP/quota/429 failures use the bounded shared reader and retry hint without automatic replay.
The presets do not grant metric writes, alerts, dashboard mutation or log-query APIs, and the named operations issue GET requests only.
No real tenant, credential, metric query or billed call was used during implementation.

Sources: [Monitoring API authentication](https://docs.cloud.google.com/monitoring/api/v3/authorization), [time-series list scope, point paging and aggregation](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list), [descriptor list](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.metricDescriptors/list), [project selector and metrics-scope semantics](https://docs.cloud.google.com/monitoring/api/v3/filters), [typed values/distributions](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/TypedValue), and [metric model and intervals](https://docs.cloud.google.com/monitoring/api/v3/metric-model).
Synthetic tests in `test/google-cloud-monitoring.test.ts` verify fixed request filters, point/page limits, value types and precision, label/exemplar privacy, partial errors and both real template/registry contracts.
