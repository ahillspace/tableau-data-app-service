# Google Play aggregate health reporting

Package and preset `google-play-reporting`, export `googlePlayReportingProvider`, supply `google-play-reporting.crash.get`, `google-play-reporting.crash.query-daily`, `google-play-reporting.anr.get`, and `google-play-reporting.anr.query-daily`.
This is the [Play Developer Reporting API](https://developers.google.com/play/developer/reporting), separate from Android Publisher submission APIs.
The package pins the currently documented `v1beta1` interface and exposes no release, billing, individual error, stack trace, or app mutation endpoint.

Import a dedicated Google service-account JSON key through normal sealed credential import.
The preset exchanges an RS256 assertion at Google's fixed OAuth token endpoint with `https://www.googleapis.com/auth/playdeveloperreporting` and delivers only the resulting bearer to the fixed reporting API.
Follow [Google's setup guide](https://developers.google.com/play/developer/reporting/overview): enable the API and grant the service account the necessary Play Console read-only app permissions.
The OAuth scope alone does not grant access to an app.
The operation binding fixes `packageName`, for example `com.example.report`; callers cannot select another app or provider host.
A manually configured compatible Google authorization-code connection with the same scope is also accepted; no extra OAuth preset is supplied.

Each query accepts ISO `fromDate` and end-exclusive `toDate`, covering at most 90 days.
Requests use daily aggregation in `America/Los_Angeles`, `OS_PUBLIC`, no dimensions, no filter, and a fixed page size of 100.
[Crash queries](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate/query) select `crashRate`, `userPerceivedCrashRate`, and `distinctUsers`.
[ANR queries](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.anrrate/query) select their corresponding ANR rates and `distinctUsers`.
Returned decimal values and confidence intervals retain native strings without floating-point conversion.
Rates are percentages; distinct users are rounded native normalization counts and must not be summed across dates as unique people.
An empty or missing rows array means no returned observations, not zero percent failures or proof of complete coverage.
Rows outside the selected date interval, unexpected metrics or dimensions, non-daily periods, and non-midnight buckets fail validation.

Metric-set GET operations expose identity and native [freshness metadata](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/FreshnessInfo).
Check the DAILY latest end time before selecting a range; daily and hourly freshness may differ.
No automatic freshness clipping or synthetic zero rows are applied.
Each query returns one bounded page and optional `next` object.
Pass that object unchanged as `cursor` with the original dates.
The object carries the native opaque page token plus app, metric set, and date context, checked before any continuation request.
Its context is not cryptographic proof of a prior TDAS call; upstream token authority and the fixed application binding remain authoritative.
Tokens are never interpreted as URLs or credentials, and no automatic pagination or replay occurs.
Responses are bounded to 100 rows and the shared 8 MiB body limit.
Permission errors remain errors, and throttling exposes validated Retry-After when available.

Nine combined Apple/Play synthetic tests cover discoverable presets, actual request bodies, decimal/confidence interval preservation, metric-set identity, continuation context, safe empty data, and throttling without replay.
No real app account, service-account credential, authenticated reporting request, or paid API call was used.
API access remains subject to native quotas, permissions, data availability, and Google's beta interface lifecycle.
