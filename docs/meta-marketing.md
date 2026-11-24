# Meta Marketing account reporting

The `metamarketingProvider` package provides read-only account discovery, campaign metadata and bounded synchronous Ads Insights.
The shared `meta-marketing` template seals a separately obtained Meta user or system-user access token and sends it as Bearer authorization to the exact base `https://graph.facebook.com/v27.0`.
No app login, token exchange, user impersonation, ad creation or campaign/budget mutation is performed.
Use the required upstream ads_read permission and account/asset assignment; permission alone does not grant access to an arbitrary account.
The [Marketing API access guide](https://developers.facebook.com/docs/marketing-api/overview/authorization/) describes app, token and asset authority.
Static tokens are not automatically extended/refreshed by this preset; the operator must replace expired/revoked tokens using the normal sealed credential flow.
A separately configured compatible authorization-code definition can bind these reads, but the package does not claim a standard OAuth refresh flow for Meta long-lived tokens.
Shared ownership shares the connected token's authority across its audience; personal ownership requires each viewer's independently authorized token.

The package pins v27.0, as shown in the [official Business SDK configuration](https://github.com/facebook/facebook-python-business-sdk/blob/main/facebook_business/apiconfig.py) and [v27 Marketing reference](https://developers.facebook.com/docs/marketing-api/reference/v27.0/).
The general [version table](https://developers.facebook.com/docs/graph-api/changelog/versions/) currently lags some linked references/SDK versions; the package does not infer release/expiry dates from that disagreement or silently upgrade versions.
Confirm the pinned version against the app's supported production version before deployment.

For a Meta integration that requires `appsecret_proof`, use the `meta-marketing-proof` template.
Set the Meta app secret in the definition's write-only `clientSecret` field and the issued access token in the shared or personal connection credential.
For each checkout the service computes HMAC-SHA256 over the owner's access token using the current app secret and sends its hex digest as `appsecret_proof` alongside bearer authorization.
The destination is one versioned Graph API base.
Both inputs can rotate independently, and a request already holding a lease may finish using the earlier pair.
The named reports project pagination into an opaque cursor, so their results omit provider paging URLs and proofs.
Graph's native response format is available through native routing. [Meta Business SDK proof implementation](https://github.com/facebook/facebook-python-business-sdk/blob/main/facebook_business/session.py)

| Operation | GET path | Binding options |
| --- | --- | --- |
| `meta-marketing.accounts.list` | `/me/adaccounts` | Empty options |
| `meta-marketing.campaigns.list` | `/act_{id}/campaigns` | adAccountId as bare digits |
| `meta-marketing.insights.query` | `/act_{id}/insights` | adAccountId as bare digits |

Account discovery selects ID, account ID, name, currency, timezone and status where supplied, without owner/contact metadata.
It uses the user-token /me/adaccounts edge; system-user reporting should use an operator-known assigned account ID rather than assuming this user edge enumerates system-user assignments.
App Review/access tiers and asset assignment govern production API access separately from ads_read and the service audience.
Bind subsequent reads to the explicitly selected adAccountId; the returned account_id must match it.
Campaign output keeps identity/name/status/objective and timestamps rather than ad creatives, targeting, leads or customer data.
Insights output keeps date bounds, source account currency, spend, impressions/clicks/reach and action/action-value metadata.
No provider-generated export or paging URL is returned or followed.

```ts
const accounts = await service.capability("meta-marketing", "meta-marketing.accounts.list", {limit:20});
// Operator binds the selected account ID to the reporting operations.
const report = await service.capability<{
  data:{account_id:string;account_currency?:string;date_start:string;date_stop:string;spend?:string}[];
  after:string|null;
}>("meta-marketing", "meta-marketing.insights.query", {
  since:"2026-11-01",until:"2026-11-07",level:"account",granularity:"day",limit:20,
});
render(accounts, report.data);
```

The [Insights reference](https://developers.facebook.com/docs/marketing-api/insights/) defines fields, levels, date filters and daily/total reporting.
The package accepts an explicit positive/inclusive interval of at most 31 dates, account or campaign level and day or total granularity.
It sends fixed selected fields and time_increment=1 or all_days; it does not expose arbitrary breakdowns or a raw filtering language.
Dates/report buckets use the provider's ad-account/reporting conventions, not an automatic UTC conversion; retain the account timezone.
Rows must match the bound account and remain inside the requested date interval.
A successful empty data array is returned as empty observations, not invented zero spend or proof that delivery never occurred.

Spend and action values remain decimal strings with source currency; counts remain strings to preserve large integers.
Spend is in account currency units, not necessarily USD or integer cents.
Do not add distinct action types as mutually exclusive conversions, or sum daily unique reach as though it were a period-wide distinct count.
Attributed/modelled conversions can be delayed or revised and are not independently verified transactions.
Keep extraction time, source field definitions and the account/ad-set attribution configuration with a comparable report.
The package does not offer deprecated action-report-time/unified-attribution switches as guaranteed controls.
The [current best-practices note](https://developers.facebook.com/docs/marketing-api/insights/best-practices/) explains changes that can make those parameters ignored in favor of Ads Manager behavior.
No requested or effective attribution window is fabricated when the API does not return it.

Pages are capped at 100 rows and 8 MiB decoded JSON, with one GET per invocation and no retries or page traversal.
If after is non-null, pass it unchanged with the same operation/account/dates/level/granularity/limit and token authority.
The package reconstructs its own fixed path and query from that opaque cursor; it never follows paging.next, which may contain an access token.
A next URL without the required cursor is an error, and a cursor without a next page does not force continuation.
Pagination is not a snapshot; do not combine changing extraction contexts as if they were one immutable report.
HTTP and Meta error envelopes remain failures rather than triggering hidden token exchange or fallback accounts.

Large/heavy reporting can exceed synchronous service limits even within a local row cap.
The [official Business SDK account edge](https://github.com/facebook/facebook-python-business-sdk/blob/main/facebook_business/adobjects/adaccount.py) defines asynchronous reporting via POST on the same account insights edge, followed by report-run status/results reads.
That creates a report job rather than an ad, but is outside these GET-only named operations.
No report job, export URL, poll loop or unbounded async download is created automatically.
Use the native API with an explicitly designed bounded job/status/result workflow if required, keeping the original account/report parameters and protecting returned capability URLs.
Observe current Meta app/business/account rate and usage headers when scheduling; these reads do not provide an unlimited quota or spend-control boundary.

Fixtures verify all three paths, pinned version/account context, field/time query shape, large decimal/count strings, dropped token-bearing URLs, cursor handling and errors.
No Meta token, account, report generation, private read, billed service call or ad mutation was used.
Live app eligibility, account permissions, appsecret_proof requirements, attribution settings and API version availability remain operator verification tasks.
