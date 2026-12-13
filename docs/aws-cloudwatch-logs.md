# CloudWatch Logs source-bound reporting

`cloudWatchLogsProvider` from `src/extensions/aws-cloudwatch-logs/operations.ts` exposes `aws-cloudwatch-logs.events.filter` and `aws-cloudwatch-logs.events.get`.
The `aws-cloudwatch-logs` template uses shared static AWS credentials and SigV4 service `logs`.
It reads existing same-account events with a fixed group/stream boundary and selected JSON fields.
It does not start an Insights query, execute SQL, tail live logs, expand a log-record pointer, unmask data or modify a log resource.

## Why direct event reporting instead of existing Insights results

The official [GetQueryResults](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_GetQueryResults.html) API reads an existing Insights query and now supports paginated CWLI results.
Its result metadata contains a count of groups scanned but no complete source-group identity list.
[DescribeQueries/QueryInfo](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_QueryInfo.html) can expose an optional singular group name and query text, which does not establish the full source set for a multi-group, SOURCE, SQL or cross-account query.
The package therefore does not treat a known query ID or a single matching group as proof that every source belongs to the configured reporting scope.
An Insights result contract needs separately verified query provenance and an explicit field contract before becoming named execution.
This package uses the source-bound event APIs below instead and does not claim those events are Insights aggregates or transformed-query output.
No `@ptr`, GetLogRecord or raw-message fallback is exposed.

## Fixed account and projection setup

Seal the intended AWS identity through the shared SigV4 credential setup, including session token and actual expiry for temporary credentials.
The provider does not load environment credentials, assume roles, call STS or refresh a session.
Use these operator options to choose the source and visible fields:

```json
{
  "region": "us-east-1",
  "logGroupName": "/reports/service",
  "logStreamNames": ["reporting"],
  "fields": ["service", "duration", "outcome"]
}
```

The group is a literal same-account name, not an ARN or cross-account identifier.
The stream allowlist contains 1 to 100 exact names and is not chosen by a viewer.
The signed identity and narrowly scoped IAM resources define the account boundary; no account-routing header is invented.
Select only report-oriented groups/streams whose visible fields are suitable for the connected Data App.
Native routing remains as powerful as the IAM identity and is not automatically constrained by these named options.

The template's exact destination is `https://logs.us-east-1.amazonaws.com`.
For another supported region, change the exact definition host, SigV4 region and operation option together.
The initial commercial subset is `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `eu-west-1` and `eu-central-1`.
Other partitions, FIPS, dual-stack and arbitrary hosts are outside the initial named contract.
The router and shared signer enforce the exact bound destination/service/region.

An optional operator `filterPattern` applies to every `events.filter` read.
Callers cannot replace it or request a different pattern.
`events.get` binding options exclude `filterPattern` because GetLogEvents cannot enforce that pattern.
Saving a get binding with a pattern is rejected, and existing affected bindings are unavailable until corrected.
Configure separate binding options for each operation when both views are required.

## Event data and privacy behavior

[FilterLogEvents](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_FilterLogEvents.html) sends the fixed group, all configured streams, optional fixed filter pattern and `unmask: false`.
[GetLogEvents](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_GetLogEvents.html) accepts one caller-selected stream from the fixed allowlist and also sends `unmask: false`.
Both require an ordered explicit epoch-millisecond `startTime`/`endTime` window no longer than 24 hours and a requested limit from 1 to 10,000, defaulting to 100.
The 24-hour limit is a local reporting bound, not a provider retention promise.
GetLogEvents excludes events at or after endTime; FilterLogEvents documents exclusion of events later than endTime, so its upper boundary is inclusive.
Use the chosen operation consistently and deduplicate IDs/timestamps appropriately when building adjacent windows.
Late ingestion and concurrent updates mean these pages are not immutable snapshots.

Each native event message is parsed as JSON, then only the operator's selected top-level fields are returned.
The raw event `message` is always removed.
Outputs retain timestamp, optional ingestion/event identity, the approved stream name, selected `fields`, `projectionStatus` and `missingFields`.
Malformed JSON and non-object JSON produce metadata plus an explicit status, empty fields and `partial: true` rather than exposing the original text or pretending to have complete business data.
Missing selected fields remain absent and appear in `missingFields`; they are not filled with zero or an empty string.
Non-finite numeric values and excessively deep selected JSON fail projection rather than being silently serialized into different values.

Selecting a JSON map/list field authorizes that entire selected business value; selection is not recursive PII redaction.
Do not select a nested object that includes data the connected app should not receive.
A JSON property named `message` is returned only if explicitly selected as a business field; this never enables fallback to the entire raw transport message.
For transformed log groups, both direct event APIs return original events rather than transformed Insights output, so selected fields must exist in the original JSON.

## Pagination, IAM and verification

Provider pages can be empty or partially full before completion and are bounded by 1 MiB/10,000 events.
FilterLogEvents completes only when its next token is absent; an empty page with a token remains pageable, and a repeated identical token fails explicitly.
GetLogEvents forward tokens are never null upstream; the documented completion signal is equality with the token supplied in the request.
The package converts that equality to `nextToken: null` and otherwise preserves the opaque forward token.
Both operations fix ascending/forward traversal and require endTime so pagination cannot become an unbounded tail.
Continue with unchanged source/options/window/connection.
Tokens expire according to the provider; do not interpret one as a URL or construct it.
There is no automatic polling, paging or replay.

Grant only `logs:FilterLogEvents` on the intended log-group resource and/or `logs:GetLogEvents` on the intended log-stream resources, following the [service authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_logs.html).
GetLogEvents uses the log-stream ARN resource type, while FilterLogEvents uses the log-group type; use the correct ARN shapes for each action.
No StartQuery, GetQueryResults, GetLogRecord, logs:Unmask, write, subscription or export permissions are needed.
AWS quotas vary by action/region and reads can incur charges; no unlimited-throughput or cost-free claim is made.
Responses are bounded to 8 MiB decoded JSON, and HTTP429/modeled throttles are explicit no-replay errors without raw AWS diagnostics.

The [official AWS service model](https://github.com/boto/botocore/blob/develop/botocore/data/logs/2014-03-28/service-2.json) specifies API version `2014-03-28`, POST `/`, JSON 1.1, `application/x-amz-json-1.1` and target prefix `Logs_20140328`.
The shared signer signs the exact target/body and credentials using service `logs` in the bound region.
`node --test test/aws-cloudwatch-logs.test.ts` checks template/discovery, source/projection enforcement, exact requests, raw-message removal, partial/missing fields, both continuation semantics, permissions/throttles and no replay with synthetic responses.
Shared signing/custody/router tests establish credential and signature behavior separately.
No real log group, AWS key, query, unmasked event or charge was used.
