# European Central Bank exchange-rate reporting

The `ecbProvider` package uses the current ECB Data Portal SDMX 2.1 REST service at `https://data-api.ecb.europa.eu/service`.
Use the anonymous shared `ecb` template and empty binding options.
No key, OAuth scope, account or paid entitlement is needed for this public feed.
The [ECB data-query reference](https://data.ecb.europa.eu/help/api/data) and [web-service introduction](https://data.ecb.europa.eu/help/getting-data-web-services-sdmx-0) describe the series key and supported output formats.

`ecb.exchange-rates.query` sends GET `/data/EXR/D.{currencies}.EUR.SP00.A` with explicit startPeriod/endPeriod and format=jsondata.
It selects daily spot-reference rates denominated in EUR, with one to five unique ISO-style currency codes and a date interval no longer than 366 days.
A syntactically valid currency code need not have an ECB series or observations for the requested interval.
The returned `unresolvedCurrencies` explicitly lists requested currencies absent from the response or without observations.
No rate is invented for a missing publication day or unsupported currency.

```ts
const rates = await service.capability<{
  prepared:string;unresolvedCurrencies:string[];
  series:{dimensions:Record<string,string>;observations:{date:string;value:number|string|null;attributes:Record<string,unknown>}[]}[];
}>("ecb", "ecb.exchange-rates.query", {
  currencies:["USD","GBP"],startDate:"2025-01-02",endDate:"2025-01-10",
});
render(rates.series, rates.unresolvedCurrencies);
```

A value is the selected currency's units per EUR for this fixed series definition, not a EUR-per-currency rate or executable trading quote.
The response preserves currency/denominator/frequency/type/suffix dimensions and provider preparation time.
Series and observation SDMX attributes are decoded from validated dictionary indexes; their dictionaries retain labels for statuses, units, multipliers and source codes.
Nulls remain unknown/missing and provisional/status attributes are not silently dropped.
The decoder checks the returned currency slice, daily dates and requested window, rejecting unsupported layouts instead of guessing dimension positions.
Historical rates may be revised; preserve extraction time and status attributes with a report.
Reference rates are informational rather than guaranteed transaction prices; use the ECB's definitions and [euro foreign-exchange reference-rate information](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) for publication policy and conventions.

There is no row cursor in this named operation.
For larger histories split into explicit nonoverlapping date windows and reconcile on currency/date; do not carry forward weekends or missing observations as measured data.
Output is capped at five series with 367 observations each and 8 MiB decoded JSON.
One invocation makes one GET without retries or redirect following; HTTP, no-data/malformed and rate-limit responses remain errors.
For other ECB datasets, structures, frequencies or CSV use native `service.fetch` with the official Data Portal query builder and explicit bounds.
Returned SDMX links are omitted and never used as destinations.
Attribute text remains untrusted source text for display.
Observe the ECB's reuse/attribution policy and cache deliberately; this package does not promise an unlimited quota or implement a polling service.

On 2026-11-24 a real anonymous GET through the actual operation handler returned two USD daily observations for 2025-01-02 through 2025-01-03 and passed output validation with a 20-second timeout and manual redirects.
Fixtures verify the fixed EXR request, decoded provisional/unit attributes, dictionary-index validation, input bounds and HTTP 429.
No private account, trade or financial mutation was performed.
