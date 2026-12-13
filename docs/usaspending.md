# USAspending public award and spending reporting

`usaspendingProvider` uses the anonymous shared `usaspending` template and exact `https://api.usaspending.gov` origin.
The [official endpoint index](https://api.usaspending.gov/docs/endpoints) states that authorization is not currently required.
Bindings use empty options and no credentials or scopes.
All operations perform public reads, including the search APIs that use JSON POST.
No award, recipient or government financial record is changed.

| Operation | Grain and bounds |
| --- | --- |
| `usaspending.agency.get` | One 3-4 digit top-tier code and explicit federal fiscal year |
| `usaspending.awards.search` | Prime awards, fixed reporting projection, page 1-1,000, limit 1-100 |
| `usaspending.spending.over-time` | Prime transactions, explicit month/quarter/fiscal-year/calendar-year aggregation |

```ts
const agency = await service.capability("usaspending", "usaspending.agency.get", {
  toptierCode: "020", fiscalYear: 2025,
});
const awards = await service.capability("usaspending", "usaspending.awards.search", {
  startDate: "2025-01-01", endDate: "2025-01-31",
  awardTypeCodes: ["A", "B", "C", "D"],
  awardingAgencyName: "Department of the Treasury", page: 1, limit: 25,
});
const trend = await service.capability("usaspending", "usaspending.spending.over-time", {
  startDate: "2025-01-01", endDate: "2025-12-31",
  awardTypeCodes: ["A", "B", "C", "D"], group: "month",
});
```

Searches require an explicit inclusive interval of at most 366 days, starting no earlier than 2007-10-01, and unique official award-type codes.
Award search requires codes from exactly one provider group.
The groups are contracts (A-D), IDVs (`IDV_A`, `IDV_B`, `IDV_B_A`, `IDV_B_B`, `IDV_B_C`, `IDV_C`, `IDV_D`, `IDV_E`), grants (02-05), direct payments (06, 10), loans (07, 08), and other assistance (09, 11).
The [award search contract](https://github.com/fedspendingtransparency/usaspending-api/blob/master/usaspending_api/api_contracts/contracts/v2/search/spending_by_award.md) describes the group-specific fields.
The provider's [validation rules](https://github.com/fedspendingtransparency/usaspending-api/blob/master/usaspending_api/common/helpers/api_helper.py) reject searches that combine groups.
Use the exact official top-tier agency name when filtering; a code alone is not substituted into that name filter.
The award projection includes IDs, group-specific dates and amounts, type and awarding agency/subagency, without recipient names or addresses.
Contracts and IDVs retain their native `Contract Award Type`.
Assistance and loans retain `Award Type`.
Loan pages retain `Issued Date`, `Loan Value` and `Subsidy Cost` with their native labels, including nulls and zero values.
Date filtering selects awards associated with the interval; `Award Amount` is the award-level total and can include activity outside that interval.
For obligations over time use the transaction-level operation instead of summing award totals.
Award search sorts descending by `Loan Value` for loans and by `Award Amount` for other groups, and exposes the original `page_metadata` plus `nextPage`.
Keep every date/type/agency filter fixed while changing only page.
`nextPage:null` with `pageLimitReached:true` means the local 1,000-page ceiling was reached despite upstream `hasNext`; split the reporting scope rather than claiming completeness.
Numbered pages are not immutable snapshots and updates or equal sort values can cause page shifts; reconcile by stable `generated_internal_id` and record the extraction time.
No endpoint-returned URL or experimental last-record cursor is followed.

The [time aggregation contract](https://github.com/fedspendingtransparency/usaspending-api/blob/master/usaspending_api/api_contracts/contracts/v2/search/spending_over_time.md) distinguishes transaction obligations from award totals and subawards.
Transaction aggregation can combine award groups in one request.
This operation fixes `spending_level: "transactions"`, retains aggregate obligations, available category obligation breakdowns and nullable total outlays, and returns at most 14 groups.
A federal fiscal year starts October 1; month values are fiscal month ordinals, so calendar January can be fiscal month 4.
Preserve the returned `time_period` keys rather than parsing month as a calendar-month number.
A missing or null outlay is not zero, and obligations are not payments or outlays.
Money remains the API's numeric JSON representation in dollars; do not assume arbitrary decimal precision or infer currency conversions.
Provider `messages` remain visible, including coverage and data warnings.
Reporting can lag agency submissions, be revised, and differ by award/transaction/date grain; an empty search is not proof that no spending occurred.

Each invocation makes one upstream request with no automatic retries and an 8 MiB decoded JSON ceiling.
HTTP 429, non-success status, malformed JSON, mismatched agency/year/page/group and oversized results fail explicitly.
Native `service.fetch("usaspending", "/api/v2/agency/020/?fiscal_year=2025")` supports further documented public reporting paths under the same host; apply independent bounds and preserve warnings.
Do not follow returned download links without a separate transport/authority review.

On 2026-11-24, the actual operation handlers passed output validation against anonymous public responses for Treasury FY2025 metadata, a one-row contract award search and a two-day monthly transaction aggregate, with manual redirects and 20-second request timeouts.
Those live reads returned agency identity 020, one award with a stable internal ID, and transaction obligations with null outlays and provider messages.
Fixture tests cover native request bodies, fixed fields/grain, pagination, warnings/nulls, date bounds, mismatched identities/groups/pages and HTTP 429.
No private account, API key, financial account connection or external write was used.
