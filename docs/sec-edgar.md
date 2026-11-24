# SEC EDGAR public financial reporting

`secedgarProvider` supplies four anonymous, read-only operations on the exact `https://data.sec.gov` origin using the shared `sec-edgar` template.
No API key or OAuth scope is needed.
Every binding requires public runtime options `{applicationName, contactEmail}` supplied by the operator; use the actual responsible application's name and a real monitored contact email.
The provider sends `User-Agent: <applicationName> <contactEmail>` on every call and rejects header injection.
No contact identity is embedded in the template or supplied by this guide.
Do not run a SEC request until those real values are configured.
The [SEC developer resources](https://www.sec.gov/about/developer-resources) require declared automated access and a combined maximum of ten requests per second across machines.
The operator must schedule aggregate service traffic below that ceiling and cache reusable public responses.
This package makes one request per invocation, has no automatic retries and does not implement a distributed rate limiter.

Bind the following names to the template, using the same real contact options on each binding.

| Operation | Purpose |
| --- | --- |
| `sec-edgar.submissions.get` | Company identity, recent filing metadata and additional history filenames |
| `sec-edgar.submissions.file` | One supplemental history filename selected from that metadata |
| `sec-edgar.xbrl.concept` | One company concept, exact reported unit and selected fact page |
| `sec-edgar.xbrl.frame` | One calendar frame across reporting entities |

```ts
const filings = await service.capability("sec-edgar", "sec-edgar.submissions.get", {
  cik: "320193", offset: 0, limit: 25,
});
const eps = await service.capability("sec-edgar", "sec-edgar.xbrl.concept", {
  cik: "320193", taxonomy: "us-gaap", tag: "EarningsPerShareBasic",
  unit: "USD/shares", offset: 0, limit: 25,
});
const assets = await service.capability("sec-edgar", "sec-edgar.xbrl.frame", {
  taxonomy: "us-gaap", tag: "Assets", unit: "USD",
  period: "CY2025Q1I", offset: 0, limit: 25,
});
```

These are illustrative public identifiers, not a claim that each entity reports each requested concept in every period.
CIKs are padded to ten digits for requests and checked against returned identities.
Recent submission columns must align before they are converted into filing rows.
The [official API description](https://www.sec.gov/search-filings/edgar-application-programming-interfaces) describes recent history as at least a year or 1,000 filings, whichever is more, with supplemental files for older history.
Pass only a returned same-CIK supplemental filename to `submissions.file`; arbitrary URLs are never followed.
All four operations use local `offset`/`limit` slicing of one downloaded JSON document, with at most 100 returned rows.
`nextOffset` is local pagination, not a server cursor or snapshot guarantee; repeated invocations download the document again and may observe revisions.
The decoded response ceiling is 8 MiB, including data not selected for the returned page.
Larger full-market frames or company histories can fail explicitly with `provider-response-too-large`; use SEC's documented nightly bulk archives in a separately controlled ingestion workflow.

Concept results preserve `accn`, `start` where present, `end`, `form`, `filed`, fiscal context and calendar frame where provided.
They retain amended and repeated facts; do not automatically treat the last array element as the authoritative latest value.
`availableUnits` and `unitNotFound` distinguish an absent exact unit from a reported zero.
A concept unit such as `USD/shares` becomes `USD-per-shares` only in a frame path.
Frame periods use `CYyyyy`, `CYyyyyQn` or `CYyyyyQnI`; frames choose a company's last-filed fact fitting the calendar window and fiscal periods can differ between companies.
Keep each entity's accession and actual dates alongside its value.
JSON numeric values remain JavaScript numbers, with their corresponding precision limitations; this provider does not manufacture exact decimal strings.
Custom company taxonomies, dimensional breakdowns, filing document downloads and EDGAR filing submission/authentication APIs are outside this package.
Native `service.fetch("sec-edgar", "/submissions/CIK0000320193.json", {headers:{"User-Agent": operatorDeclaredUserAgent}})` is available for explicitly managed public reads, subject to the same contact and fair-access requirements.
Do not concatenate or follow remote URLs from filings.

Fixture tests exercise request paths/contact headers, aligned history, supplemental CIK binding, unit selection, filing context, identity mismatches and HTTP 429.
No live SEC data request was made because no real operator contact was supplied.
