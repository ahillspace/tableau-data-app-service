# OpenFEMA disaster and public-assistance reporting

The `openfemaProvider` package uses the anonymous shared `openfema` template at the exact base `https://www.fema.gov/api/open`.
No key, account, OAuth scope or private authority is needed.
The [current official OpenAPI](https://www.fema.gov/api/open/metadata/v3.0/OpenApi.json) documents both named v2 datasets, fields and API query parameters.
The general [OpenFEMA API guide](https://www.fema.gov/about/openfema/api) and [FEMA-owned examples](https://github.com/FEMA/openfema-samples) provide additional query/paging guidance.
The documentation website may present an access challenge in some networks while the public API continues to respond; this package never bypasses such controls.

| Operation | GET dataset | Bound/filter |
| --- | --- | --- |
| `openfema.declarations.query` | `/v2/DisasterDeclarationsSummaries` | Positive declaration-date window up to 366 days, optional state |
| `openfema.assistance.projects` | `/v2/PublicAssistanceFundedProjectsDetails` | One explicit disaster number |

Declarations retain disaster number, declaration type/title, incident dates/type, designated area/FIPS codes, assistance-program flags and provider refresh time where supplied.
A declaration row describes a designated area, not necessarily a unique disaster.
Deduplicate disaster counts by disasterNumber after considering the intended geography; do not count each county/designated area as another national disaster.
Program-declared flags indicate program designation rather than household eligibility, actual payments or final approved assistance.

Project reporting selects only project identifiers/categories/status, state/county, monetary totals, obligation dates and refresh time.
It excludes applicant names, free-form project/application titles and individual assistance/claims records.
The v2 source contains obligated project worksheets; projects still before obligation are not represented.
Do not equate obligations, project amounts and cash disbursements or add federalShareObligated and totalObligated together as independent funding.
Values remain the provider's JSON numbers, including nulls; no additional precision or official financial reconciliation is claimed.
The dataset describes operational-system financial data, which may differ from official federal financial reporting and can change after source migration or correction.

```ts
const declarations = await service.capability<{
  results:{disasterNumber:number;state:string;designatedArea:string}[];nextSkip:number|null;
}>("openfema", "openfema.declarations.query", {
  fromDate:"2025-01-01",beforeDate:"2025-02-01",top:100,skip:0,
});
if (declarations.results[0]) {
  const projects = await service.capability("openfema", "openfema.assistance.projects", {
    disasterNumber:declarations.results[0].disasterNumber,top:100,skip:0,
  });
  render(projects);
}
```

Declaration fromDate is inclusive and beforeDate exclusive, permitting adjacent windows without overlap.
The package builds typed OData-style filters and fixed selected fields; raw filter strings, arbitrary dataset paths and returned URLs are not inputs.
Every query requests `$inlinecount=allpages`, since metadata.count is not a usable total without that option.
Pages use top 1-1,000 and skip 0-1,000,000, with a fixed deterministic dataset sort.
Keep every filter and top unchanged while passing nextSkip, and stop when null.
Returned metadata must match requested top/skip/entity/version; URL/query echoes and unused extensions are omitted.
The next value is calculated from returned rows and total count and is never followed as a link.
An offset scan is not a snapshot, and source refreshes can move records or counts; record extraction time and reconcile identifiers deliberately.
No page is fetched automatically, no request is retried and decoded JSON is capped at 8 MiB.
HTTP, access-challenge, malformed and throttling responses remain errors rather than empty success.
Use native routing for other official datasets or CSV exports with explicit fields/filters/bounds.

Observe the [OpenFEMA terms and citation requirements](https://www.fema.gov/about/openfema/terms-conditions), including dataset endpoint/version and access time.
Identify FEMA/OpenFEMA as the source without implying FEMA endorsement, and include the applicable non-endorsement/source disclaimer when publishing a derived report.
FEMA does not guarantee the source is complete or error-free; this package does not turn it into certified official reporting.
Render provider descriptions/titles as untrusted plain text.

On 2026-11-24 real bounded public GETs through both actual handlers passed validation with a 20-second timeout and manual redirects.
The declaration example returned one designated-area record and count metadata; the disaster-4853 assistance example returned one selected project and count metadata.
The official OpenAPI independently confirmed the v2 assistance endpoint even though an older federal catalog entry still links v1.
Fixtures verify both paths, selected non-personal fields, counts/page context, omitted URLs, typed input bounds and HTTP errors.
No credentials, private records, forms, assistance applications or mutations were used.
