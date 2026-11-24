# U.S. Treasury Fiscal Data reporting

The `treasuryProvider` package provides anonymous read-only reporting on the exact base `https://api.fiscaldata.treasury.gov/services/api/fiscal_service`.
Use the shared `treasury` template and empty binding options.
No API key, registration, OAuth scope or private authority is needed.
The [official API documentation](https://fiscaldata.treasury.gov/api-documentation/) specifies fields, filters, sort, JSON metadata and page-number pagination.

| Operation | GET endpoint | Selected fields |
| --- | --- | --- |
| `treasury.debt.query` | `/v2/accounting/od/debt_to_penny` | record_date, total public debt outstanding, publicly held debt and intragovernmental holdings |
| `treasury.exchange-rates.query` | `/v1/accounting/od/rates_of_exchange` | record_date, country-currency description, exchange_rate and effective_date |

Each operation requires explicit inclusive date bounds of at most 366 days, a page number starting at one and pageSize of 1-1,000.
The exchange-rate operation also requires one exact countryCurrency label, such as Canada-Dollar.
Filter values reject API delimiter characters; caller-provided raw filter expressions or URLs are not inputs.
Requests select fixed fields and deterministic sorts, with repeated dates additionally ordered by effective date and country-currency for exchange rates.

```ts
const debt = await service.capability<{
  data:{record_date:string;tot_pub_debt_out_amt:string;debt_held_public_amt:string;intragov_hold_amt:string}[];
  nextPage:number|null;
}>("treasury", "treasury.debt.query", {
  startDate:"2025-01-01",endDate:"2025-01-10",pageSize:2,pageNumber:1,
});
render(debt.data);
if (debt.nextPage !== null) {
  const next = await service.capability("treasury", "treasury.debt.query", {
    startDate:"2025-01-01",endDate:"2025-01-10",pageSize:2,pageNumber:debt.nextPage,
  });
  render(next);
}
```

Keep all input dates, fields and page size fixed while advancing nextPage.
The operation derives nextPage only from the requested page and reported total-pages; provider links are omitted and never followed.
Meta count must match returned data length and is checked against pageSize.
Metadata labels, intended data types, display formats, total-count and total-pages are retained.
All values remain provider strings, preserving currency precision and missing-data text; display types do not authorize a lossy JavaScript Number conversion.
A mutable offset/page scan is not a snapshot and later revisions can shift records or totals.
Business-day debt releases are not an observation for every calendar date.
Stop on nextPage=null, and investigate unexpectedly empty/changed pages rather than silently claiming complete extraction.
No page is fetched automatically and no request is retried; decoded JSON is bounded at 8 MiB.

Read the [Debt to the Penny definitions](https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/debt-to-the-penny) and [Treasury reporting rates](https://fiscaldata.treasury.gov/datasets/treasury-reporting-rates-exchange/treasury-reporting-rates-of-exchange) before computing ratios or currency conversions.
Reporting exchange rates are periodic Treasury accounting rates, not live market quotes, and effective dates matter.
Values and historical records can be corrected; keep extraction dates and methodological context for reproducible reporting.
This package makes no request-rate guarantee beyond the provider's current public policy and does not implement a scheduler or caching layer.
Use native `service.fetch` for other official datasets or CSV streaming, explicitly retaining their field definitions, bounded date filters, sort and page semantics.

On 2026-11-24 real public GETs through both actual handlers passed validation with a 20-second timeout and manual redirects.
The debt query returned two records with string currency values and next-page metadata; the Canada-Dollar query returned its bounded yearly records.
Fixtures verify both fixed paths, filtering, exact host/template, metadata and precision retention, page derivation, omitted URLs, input limits and error responses.
No key, private account, financial transaction or mutation was used.
