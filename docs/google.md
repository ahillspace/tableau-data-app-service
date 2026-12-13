# Google Workspace, Analytics and BigQuery

The `google` package exposes Sheets, BigQuery, Drive, Calendar and Google Analytics 4 through separate connection definitions.
Choose `google-sheets`, `google-bigquery`, `google-drive`, `google-calendar` or `google-analytics` to request the scopes and destinations for that product.
An operator attaches the operations a Data App uses under each definition, with contract major `1` and empty options.

## Connect a Google account

Enable the corresponding API in a Google Cloud project and create a web-application OAuth client.
Register the service's exact HTTPS `/v1/oauth/callback` redirect URI.
Enter the client ID in the template, save the client secret through operator setup and select the intended Tableau site audience.
The viewer connects using the SDK's `service.connect(definitionId)`.
The template requests offline access, uses S256 PKCE and maps Google’s refresh token and access-token expiry.
Consent, token lifetime, organization restrictions, API enablement and scope verification are managed by Google. [Web server authorization](https://developers.google.com/identity/protocols/oauth2/web-server)

The Sheets template starts with `https://www.googleapis.com/auth/spreadsheets.readonly`.
For writes choose an appropriate scope such as `spreadsheets` or `drive.file` under the same Google scope prefix and obtain a matching grant.
The file must also be shared with the Google account.
Google limits the per-file `drive.file` scope to eligible files the user selected, opened or created through the app. [Sheets scope guide](https://developers.google.com/workspace/sheets/api/scopes)

The BigQuery template requests `https://www.googleapis.com/auth/bigquery`.
Google Cloud IAM controls which projects, datasets and tables this identity can use, whether it can create jobs and whether its SQL can write.
Jobs use the explicitly supplied project for billing and execution. [BigQuery IAM](https://cloud.google.com/bigquery/docs/access-control)

For a machine connection, start from the `google-service-account` template, substitute the exact API base and the Google scope for that service, and import the service-account credential with the existing operator workflow.
For Sheets, grant the service account access to the intended files.
For BigQuery, grant the IAM permissions required for both the data and the jobs project.
Credential custody and OAuth token acquisition stay with the service.

## Spreadsheet data

| Operation | Result |
| --- | --- |
| `google.sheets.spreadsheets.get` | Spreadsheet title, locale, time zone, tab IDs and grid dimensions. |
| `google.sheets.values.get` | One range with its native row or column orientation. |
| `google.sheets.values.batch-get` | Up to 100 ranges in request order. |
| `google.sheets.values.update` | The confirmed write range and cell counts. |
| `google.sheets.values.append` | The detected table range and the confirmed appended range. |
| `google.sheets.values.batch-update` | An ordered set of write results for up to 100 ranges. |
| `google.sheets.values.clear` | The cleared range with formats and data validation preserved. |

Reads can request `UNFORMATTED_VALUE` for analysis, `FORMULA` for formula text, and `SERIAL_NUMBER` or `FORMATTED_STRING` for dates when applicable.
Google omits trailing empty rows and columns and may omit `values` for an empty range.
Keep row offsets when aligning a result with the sheet.
Writes default to `RAW`, which preserves literal input strings, including strings beginning with an equals sign.
Select `USER_ENTERED` when Sheets should parse formulas or dates.
Null input skips a cell, and an empty string writes an empty value.
An append uses the existing logical table in the supplied range.
Read back the destination before repeating an append whose response was interrupted. [Read and write cell values](https://developers.google.com/workspace/sheets/api/guides/values)

```ts
const range = await service.capability<{ values?: (string | number | boolean)[][] }>(
  "sales-sheets", "google.sheets.values.get", {
    spreadsheetId, range: "'Quarterly Revenue'!A2:C100",
    valueRenderOption: "UNFORMATTED_VALUE",
  },
);
const rows = range.values ?? [];
```

Use native routing for format changes, chart edits and spreadsheet creation.
The template base is `https://sheets.googleapis.com/v4/spreadsheets`.
For example, issue a native POST to `/${spreadsheetId}:batchUpdate` to make an explicitly selected formatting change. [Sheets batch updates](https://developers.google.com/workspace/sheets/api/guides/batchupdate)

## BigQuery data

| Operation | Result |
| --- | --- |
| `google.bigquery.datasets.list` | One page of visible datasets and any unreachable regions. |
| `google.bigquery.tables.list` | One page of table references and metadata. |
| `google.bigquery.tables.get` | Table schema, partitions, clustering, row count and size when available. |
| `google.bigquery.tables.rows` | One page of table rows with optional field selection. |
| `google.bigquery.query.estimate` | GoogleSQL validation and the available dry-run byte estimate. |
| `google.bigquery.query.run` | Initial results or a pending job reference from one SQL submission. |
| `google.bigquery.query.results` | The current completion state and one page of results for the original job. |
| `google.bigquery.jobs.get` | Job state, final error and execution statistics. |

Use named scalar query parameters to keep app values separate from the SQL text.
Pass a string or JSON null as each parameter's value and specify its BigQuery type.
The native API supports additional types such as arrays and structs.
The named submit accepts the caller's UUID `requestId`, the job location, an optional decimal `maximumBytesBilled` and a bounded wait.
Maximum bytes billed applies to the BigQuery job according to its pricing model.
A completed dry run creates no query result rows. [Jobs query](https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query) [Query cost controls](https://cloud.google.com/bigquery/docs/best-practices-costs)

```ts
const selection = {
  projectId: "example-project", location: "EU",
  query: "SELECT @value AS revenue",
  parameters: [{ name: "value", type: "NUMERIC", value: "121.95" }],
};
const estimate = await service.capability("warehouse", "google.bigquery.query.estimate", selection);
const requestId = crypto.randomUUID();
const first = await service.capability<{
  jobComplete?: boolean;
  jobReference?: { projectId: string; jobId: string; location?: string };
  pageToken?: string;
}>("warehouse", "google.bigquery.query.run", {
  ...selection, requestId, maximumBytesBilled: "10000000", maxResults: 100,
});
if (first.jobReference && (!first.jobComplete || first.pageToken)) {
  const page = await service.capability("warehouse", "google.bigquery.query.results", {
    ...first.jobReference, ...(first.pageToken ? { pageToken: first.pageToken } : {}),
  });
  // Retain page.jobComplete and page.pageToken for the next UI action.
}
```

BigQuery returns precision-sensitive integers as decimal strings and rows as ordered arrays of field values.
Use the returned schema to interpret nested and repeated values.
An initial request timeout can leave the job running.
Continue through the original job reference, location and page token.
Keep warnings from the response and consult the job's `status.errorResult` for a terminal failure.
A caller that loses the response should reconcile the submission using BigQuery's request-ID semantics.
The service does not automatically poll, replay SQL or consume every page. [Read query results](https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs/getQueryResults)

## Drive inventory and change capture

The Drive template requests `drive.metadata.readonly`.
Use `google.drive.files.list` with Google's `q` syntax to select files by parent, media type, modification time or trash state.
Pass `driveId` to query one shared drive, and retain `incompleteSearch` and `nextPageToken` when presenting a page.
Use `google.drive.files.get` for the selected file.
The metadata-only default supports file inventory and change tracking for a known shared-drive ID, but cannot enumerate shared drives.
To enumerate them with `google.drive.drives.list`, add `https://www.googleapis.com/auth/drive.readonly` to the definition's scopes and have existing viewers reconnect and grant renewed consent.
Changing the saved scopes alone does not expand an existing provider grant.
The broader `drive` scope also permits enumeration when already granted, but is not needed for this read-only workflow.
Google documents the separate authorization requirement for [listing shared drives](https://developers.google.com/workspace/drive/api/reference/rest/v3/drives/list#authorization-scopes) and accepts `drive.metadata.readonly` for [change tracking](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list#authorization-scopes).
The named operations select metadata including parents, MIME type, timestamps, size and version.
Size and version remain decimal strings.
Files can have limited metadata depending on permissions and file type. [File search](https://developers.google.com/workspace/drive/api/guides/search-files)

For a materialized inventory, obtain a checkpoint from `google.drive.changes.start` before reading the initial files.
After the initial inventory, call `google.drive.changes.list` with that checkpoint and the same drive selection.
Apply removals by ID, follow every `nextPageToken`, then persist the final `newStartPageToken` after applying that page.
A removal can reflect lost access as well as deletion. [Track Drive changes](https://developers.google.com/workspace/drive/api/guides/manage-changes)

## GA4 reports

The Analytics template requests `analytics.readonly` and uses the Analytics Admin API for account inventory and the Data API for reporting.
Use `google.analytics.accounts.list` to find accessible properties, then `google.analytics.metadata.get` to discover each property's metrics and dimensions.
Pass the numeric property ID as a string.
When using a service account, grant it access to the Analytics property.

```ts
const report = await service.capability("analytics", "google.analytics.reports.run", {
  propertyId: "123456789",
  dimensions: ["country"],
  metrics: ["activeUsers", "sessions"],
  dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
  orderBy: [{ by: "metric", name: "activeUsers", desc: true }],
  limit: 100,
  returnPropertyQuota: true,
});
```

Historical reports support named date ranges, string dimension filters joined with AND, sorting and offset paging.
Choose a consistent order when fetching additional offsets.
Metric values remain strings, and headers describe their types.
Retain the provider's metadata on thresholding, sampling and aggregation into the “(other)” row when displaying export completeness.
`google.analytics.reports.realtime` accepts real-time metrics and dimensions with optional minute ranges.
A standard property allows the preceding 29 minutes plus the current minute, and Analytics 360 allows 59 plus the current minute.
Compatibility, property access and quota are enforced by Google. [Historical reports](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport) [Real-time reports](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runRealtimeReport)

## Calendar schedules and availability

The Calendar template requests `calendar.readonly`.
Use `google.calendar.calendars.list` and `google.calendar.calendars.get` to select calendars and obtain their time zones.
`google.calendar.events.list` takes RFC 3339 bounds with offsets and returns recurring instances ordered by start time.
All-day entries have dates, with an exclusive end date.
`google.calendar.events.get` reads the selected event's timing, identity and recurrence metadata.
The named operations exclude attendee addresses and conference entry points. [Events list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)

`google.calendar.events.sync` starts a separate collection of recurring masters, exceptions and cancellations.
Start with the calendar ID, follow each page token and apply the changes before saving the final sync token.
For later updates, retain that original sync token on every request until the final page supplies its replacement.
On a service error with `upstreamStatus === 410`, discard the expired checkpoint and rebuild the calendar's local collection.
The sync operation makes one request per invocation. [Calendar synchronization](https://developers.google.com/workspace/calendar/api/guides/sync)

`google.calendar.freebusy.query` accepts up to 50 calendar IDs and returns busy intervals for the requested window.
Inspect each calendar or group's errors before treating an absent or empty interval list as available time. [Free/busy query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query)

## Verification

The operation paths, parameter locations and response kinds were checked against the public discovery documents for [Sheets v4](https://sheets.googleapis.com/$discovery/rest?version=v4) and [BigQuery v2](https://bigquery.googleapis.com/$discovery/rest?version=v2).
The additional operation contracts follow the public discovery documents for [Drive v3](https://www.googleapis.com/discovery/v1/apis/drive/v3/rest), [Calendar v3](https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest), [Analytics Admin](https://analyticsadmin.googleapis.com/$discovery/rest?version=v1beta) and [Analytics Data](https://analyticsdata.googleapis.com/$discovery/rest?version=v1beta).
Local tests exercise bounded reads and writes, report parameters, projected metadata, partial responses, incomplete jobs, checkpoint progression and expiry.
Authenticated Google tenant and billing behavior requires a configured account.
