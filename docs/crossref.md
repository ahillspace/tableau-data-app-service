# Crossref research metadata reporting

The `crossrefProvider` package reads scholarly metadata on the exact origin `https://api.crossref.org`.
Use the anonymous shared `crossref` template and empty binding options for the public pool.
If the operator supplies a real monitored contact address, set `contactEmail` in each binding to send the documented `mailto` parameter and use the polite pool.
The address is provider-facing public configuration, not a secret credential; do not invent an address or copy the example fixture address into deployment.
No sign-up, OAuth scope or provider key is required for these public operations.
The [official access guide](https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/) distinguishes public/polite access from paid Metadata Plus and its separate key header.
This package's preset does not configure or claim Metadata Plus entitlement.

| Operation | GET path | Purpose |
| --- | --- | --- |
| `crossref.works.get` | `/works/{encoded-doi}` | One DOI's deposited bibliographic, author, funding and citation-count metadata |
| `crossref.works.search` | `/works` | One date-bounded cursor page with optional text, author and funder filters |

Provide bare DOI identifiers, such as `10.1038/nphys1170`, rather than publisher or DOI resolver URLs.
The full DOI is URL-encoded as one path value and the returned DOI must match case-insensitively.
The package never follows DOI, ORCID, publisher, fulltext, reference or download URLs.
Output excludes raw references, link objects, abstracts and arbitrary extensions; it retains deposited source, publisher, member, authors, funding acknowledgements and dates where supplied.
Crossref does not provide a single universal author identity lookup here: `author` is a bibliographic name query, not a verified unique person.
Select ORCID and other source context where available before associating names with an individual.
The funder filter is a stable Open Funder Registry DOI, while output funding associations are publisher-deposited acknowledgements and award strings, not proof of a grant disbursement.

```ts
const work = await service.capability("crossref", "crossref.works.get", {
  doi:"10.1038/nphys1170",
});
const page = await service.capability<{
  totalResults:number;items:{DOI:string;title?:string[]}[];nextCursor:string|null;
}>("crossref", "crossref.works.search", {
  query:"climate",fromDate:"2025-01-01",untilDate:"2025-12-31",
  rows:20,cursor:"*",
});
render(work, page.items);
```

The [official REST contract](https://github.com/CrossRef/rest-api-doc) defines cursor `*`, next-cursor and terminal-page behavior.
Pass nextCursor back with exactly the same query/author/funder/dates/rows; it is an opaque query token, not a URL or a durable snapshot.
Stop when nextCursor is null, which the package derives from a short page even if the provider still returns a cursor value.
A full final page may require one further empty page to prove completion.
The package sorts by indexed descending because the live API rejects published/issued sorting with cursor queries.
Publication date filters include both endpoints and restrict the requested reporting interval to at most 366 dates; the sort is indexing order, not publication order.
Each page is capped at 100 works and decoded JSON at 8 MiB.
Do not automatically restart a failed scan as if it were the same snapshot; record completed DOI identities and reconcile changes deliberately.
One invocation sends one GET, and no request or page is retried automatically.

Crossref metadata is supplied by members and trusted sources and can be corrected or incomplete.
`is-referenced-by-count` measures Crossref Cited-by coverage, while `reference-count` is the work's deposited reference-list count; neither is a universal impact or quality score.
Keep source and extraction date with reports, avoid comparing these counts directly with another provider's graph and treat absent metadata as unknown.
Dates remain provider date-parts, including year-only or month-only dates.
Titles and deposited text are untrusted source content and should be escaped when displayed.
Metadata access is distinct from access to the underlying publication and its reuse licence.

The [July 2026 rate-limit update](https://community.crossref.org/t/refining-rest-api-limits-for-improved-stability-and-reliability/16137) distinguishes single-record and list requests: public lists are currently 1/second and polite lists 3/second, with different singleton limits.
Read current provider rate/concurrency headers through native routing when scheduling; the package does not implement a quota coordinator.
A contact address shared by several deployments can share a polite-pool limit.
On 2026-11-24 a public DOI lookup and one bounded date-filtered cursor page passed validation through the actual handlers with a 20-second timeout and manual redirects.
No contact identity or key was supplied, and no fulltext was fetched.
Fixtures cover DOI identity, funding/provenance projection, cursor encoding/termination, supported sorting, explicit contact, malformed output and HTTP 429.
