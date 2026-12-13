# Socrata Open Data reporting

The `socrataProvider` package reads one operator-pinned dataset on one HTTPS catalog origin.
Use the `socrata` template with the public demonstration origin `https://soda.demo.socrata.com`, then bind `catalogOrigin` and `datasetId`, for example `4tka-6guv`.
For another catalog replace the definition's exact host and binding origin together.
The native router checks the exact allowlist and never follows redirects; dataset IDs are validated four-plus-four identifiers and never returned URL destinations.

The template seals an application token and places it only in `X-App-Token`.
An app token identifies an application for public query quota; it is not a private-data user authorization grant.
No OAuth scope or private dataset access is claimed.
Shared ownership fits public data; do not put a token in binding options, SDK input or a query string.
The [current SODA3 guidance](https://support.socrata.com/hc/en-us/articles/43491231777047-Using-the-SODA3-API) requires app-token or user identification for query requests.
The [application-token documentation](https://dev.socrata.com/docs/app-tokens.html) recommends the header and documents HTTP 429 throttling.
Older public SODA2.1 unauthenticated reads can still work, but are not a promise that SODA3 accepts anonymous queries.

| Operation | Request | Result |
| --- | --- | --- |
| `socrata.datasets.metadata` | GET `/api/views/{datasetId}.json` | Name and column IDs/API names/types |
| `socrata.rows.query` | POST `/api/v3/views/{datasetId}/query.json` | Bounded JSON rows, page number and limit flag |

Metadata omits attachments, download destinations and arbitrary catalog extensions.
Rows retain provider JSON values, including numeric values encoded as strings; the package does not silently coerce financial precision or timestamps.
Select only the columns needed for the Data App; public datasets can still contain personal information.
Queries accept identifier-only column names, scalar equality filters and an optional grouped count.
Numeric equality filters reject integers outside the safe JavaScript integer range before contacting Socrata.
Exact string filters remain quoted text literals, and ordinary fractional numbers remain numeric.
The package constructs SoQL and escapes text literals using the [documented doubled-quote rule](https://dev.socrata.com/docs/datatypes/text).
Arbitrary SoQL, resource joins, writes and executable expressions are not inputs.
Use native routing for richer documented SoQL, explicitly bounding its result yourself.

```ts
const metadata = await service.capability("socrata", "socrata.datasets.metadata", {});
const page = await service.capability<{rows:Record<string,unknown>[];pageNumber:number;limitReached:boolean}>(
  "socrata", "socrata.rows.query", {
    fields:["region"], equals:{source:"nn"}, countBy:true,
    pageSize:100, pageNumber:1,
  },
);
render(metadata, page.rows);
```

The generated query selects the named fields and, with countBy, adds `count(*) AS row_count` and groups by those fields.
With countBy enabled, fields cannot include `row_count` because that output name belongs to the aggregate.
Ungrouped selection and equality filters may still use a source column named `row_count`.
It orders by selected fields; the [SODA3 page contract](https://dev.socrata.com/docs/queries/page) also imposes a total ordering for paged results.
Page numbers start at one and page sizes are capped at 1,000; the package caps page number at 1,000 to discourage unbounded scans.
Advance pageNumber while preserving fields, equality filters, grouping and pageSize.
A full page sets `limitReached:true`, which does not prove another page exists; stop on a short or empty page.
Provider paging is not an immutable snapshot, and high page numbers cost more than filtered/keyset queries.
No pagination link is followed, page fetched automatically, or business request retried.
Named JSON decoding is bounded at 8 MiB; oversized/malformed responses and HTTP failures remain errors.

On 2026-11-24 independent no-key public GETs succeeded for the demonstration metadata endpoint and the legacy `/resource/4tka-6guv.json?$limit=1&$order=:id` endpoint.
No application token was acquired, and no authenticated SODA3 request was sent.
Synthetic tests verify the SODA3 JSON query/page wire contract, literal escaping, grouping, dataset identity, metadata projection, bounded results and HTTP errors.
