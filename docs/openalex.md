# OpenAlex research discovery reporting

The `openalexProvider` package reads compact research graph metadata on the exact origin `https://api.openalex.org`.
The `openalex` template seals an operator's API key and places it in the documented `Authorization: Bearer` header, rather than a URL or Data App source.
Shared ownership uses the operator's budget for its audience; a separately configured personal definition uses each viewer's own connected key and authority.
No OAuth scope, subscription credential, key registration or payment action is implemented.
Obtain and activate a key independently, then connect it using the existing static-credential flow.

The [current authentication documentation](https://help.openalex.org/api/authentication/) permits casual anonymous use, unlike earlier 2026 announcements that required keys for every request.
It requires a key for cursor continuation beyond the first page; this sustained-reporting preset therefore uses static authentication consistently.
The [pricing guide](https://help.openalex.org/access/pricing/) distinguishes free data from metered API service: verified free keys currently receive a daily allowance, while further usage may use prepaid credits or organizational plans.
Single-entity lookups are currently free under the [singleton contract](https://help.openalex.org/api/get-single-entities/); search/list costs and entitlements differ.
The service does not enforce a monetary budget or auto-purchase credits.
Each invocation makes exactly one upstream GET and no automatic retry or background traversal, and list output retains provider `meta.cost_usd` when supplied.
The key/account's existing plan, balance and vendor rate limits remain authoritative.

| Operations | Purpose |
| --- | --- |
| `openalex.works.get` | One work by W identifier or bare DOI |
| `openalex.works.search` | One year-bounded page with optional text, author, topic, funder and OA selection |
| `openalex.authors.search` / `.get` | Candidate author discovery and identity/count profile |
| `openalex.topics.search` / `.get` | Topic discovery and classification hierarchy |
| `openalex.funders.search` / `.get` | Funder metadata, external IDs and available roll-up counts |

The [endpoint reference](https://help.openalex.org/api/endpoints/) and [entity data dictionary](https://help.openalex.org/data/) define current identities and field semantics.
Get operations accept validated W/A/T/F short IDs; returned canonical OpenAlex identities must match the requested ID.
Work DOI lookup accepts a bare DOI and requires that it match the returned primary DOI or a returned location DOI, case-insensitively.
That distinction matters because a [work can carry multiple DOI identities](https://help.openalex.org/data/works/attributes/), with the primary DOI selected by source precedence.
Returned primary DOI and location DOI/source metadata remain visible for reconciliation.
Merged IDs/redirects are surfaced as provider responses/errors, not silently followed to an arbitrary URL.
Use the current source identity to reconcile a merge explicitly rather than joining by display name.

```ts
const authors = await service.capability<{
  results:{id:string;display_name:string;orcid?:string|null}[];
}>("openalex", "openalex.authors.search", {search:"Ada Lovelace",perPage:20,cursor:"*"});
const work = await service.capability("openalex", "openalex.works.get", {
  doi:"10.1038/nphys1170",
});
const page = await service.capability("openalex", "openalex.works.search", {
  search:"climate",fromYear:2024,untilYear:2025,isOpenAccess:true,
  perPage:20,cursor:"*",
});
render(authors.results, work, page);
```

An author name search returns candidates, not a unique verified identity; inspect ORCID and source context before selecting an A identifier.
Once selected, pass authorId to works.search; topicId and funderId similarly accept T and F identifiers.
Publication windows cover at most five inclusive calendar years.
Filters are constructed from typed fields and validated IDs rather than caller-supplied raw OpenAlex expressions.
Search strings use the provider's search language and can incur different costs from list/filter queries.
Topics are model-inferred classifications, not human-certified labels; the [topic reference](https://help.openalex.org/data/topics/) explains their hierarchy.
Funding roll-ups reflect matched metadata and [funder attribution](https://help.openalex.org/data/funders/), not financial spending or causal research impact.

The [paging contract](https://help.openalex.org/api/paging/) caps per_page at 100 and basic paging at 10,000 results; this package uses cursor paging from `*` instead.
Pass `meta.next_cursor` back as cursor while keeping endpoint, search, filters, sort and perPage fixed, and stop when it is null or results are empty.
The cursor is encoded only as a query value and is never followed as a URL.
Do not move a cursor between entity types or connections or interpret it as a snapshot boundary.
Works are sorted by publication_date descending; author/topic/funder search retains provider relevance ordering.
No next page is fetched automatically, and each response is capped at 100 results and 8 MiB decoded JSON.

Counts retain the provider's cited_by_count/works_count definitions and snapshot timing; they are not comparable to Crossref counts without methodological reconciliation.
OpenAlex author disambiguation, matching and graph updates can change counts or identities over time.
OA status is retained, but PDF/landing-page URLs, fulltext, abstracts and arbitrary source links are excluded from named output and never fetched.
An OA flag alone is not a blanket copyright permission for all copies or reuse; inspect the actual publication's licence independently.
Selected authorship names and bibliographic text remain public source metadata, not verified personal contact data.
Treat all titles/descriptions as untrusted text when rendering.

Verification uses synthetic provider responses only: no real key, account signup, paid/chargeable query or OpenAlex live request was made.
Fixtures cover all eight route contracts, sealed Bearer placement, primary/secondary DOI identity, compact URL-free projection, metering, cursor/filter encoding, entity IDs, bounds and HTTP errors.
This establishes documented request construction and response handling, not current completeness, every external-ID variant or an account's actual entitlement.
