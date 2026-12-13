# Sanity published Content Lake reporting

`sanityProvider` exports sanity.documents.list, sanity.documents.get and sanity.documents.count.
The `sanity-published-read-token` template ships with reserved `https://tenant.invalid/v2025-02-19` and must be rebound to the exact `https://{projectId}.api.sanity.io/v2025-02-19` origin/base.
Bind the matching projectId and dataset in operation settings.
The version is a fixed documented API baseline, not a dynamic current-date version; review and test an explicit version change before adopting newer behavior.
The [current Query reference](https://www.sanity.io/docs/http-reference/query) advertises this baseline and project API route.

Use a read-only API token with the least dataset/document permissions needed, stored by the engine and placed in the bearer Authorization header.
Public datasets may permit anonymous published reads, but this package configures a token connection consistently and does not add anonymous or service-account assumptions.
No mutation, history, export, project-management or token-administration API is used.
Select the direct project API rather than the edge CDN so the named host and freshness semantics are explicit.
Dataset existence, read-token roles and document-level access remain provider-controlled.

Configure contentTypes with a name and reporting fields such as `{name: "slug", path: "slug.current"}`.
Only simple property paths up to five components are accepted; no joins, array expansion, GROQ fragments or arbitrary calculated expressions are inserted.
The default type list is empty and denies content queries until configured.
Review fields for sensitivity even when the source document is published.
The selected output fields support strings up to 32,768 characters, numbers, booleans, null and arrays of at most 100 scalars.
Returned field integers outside the safe JavaScript integer range retain their original JSON number text as strings, including within scalar arrays.
Object values, Portable Text, arbitrary JSON and dereferenced assets are intentionally excluded; choose scalar source paths for analytics instead.

All three operations generate fixed GROQ from those operator bindings and named values.
Requests POST `/data/query/{dataset}?perspective=published&resultSourceMap=false` with JSON `{query, params, returnQuery:false}`.
Perspective is a URL option, not an unsupported request-body property.
The package explicitly excludes drafts and release-version document ID namespaces in addition to requesting the published perspective.
Inputs cannot switch to raw/drafts/release perspectives, another project/dataset, source maps or arbitrary GROQ.
See [Query API parameter rules](https://www.sanity.io/docs/http-reference/query) and [published perspectives](https://www.sanity.io/docs/content-lake/perspectives).

List/count input accepts a type and up to ten equality filters on configured field aliases.
Values are encoded as GROQ params rather than interpolated into query text, including strings containing quotes or syntax characters.
Numeric filters reject integers outside the safe JavaScript integer range before contacting Sanity.
Exact string filters remain strings, and ordinary fractional numbers remain numeric.
String equality filters are limited to 1,024 Unicode code points, independently from the larger output-string bound.
Longer values fail before contacting Sanity because [GROQ equality search](https://www.sanity.io/docs/specifications/groq-operators) does not support strings longer than 1,024 characters.
The [Content Lake limits](https://www.sanity.io/docs/content-lake/technical-limits) explain that longer searchable terms are omitted from the index without an error.
Get accepts the bound type and a published document ID.
Missing content is an empty documents array, and count returns the provider's nonnegative integer count rather than inventing a 404.
Sanity's query endpoint evaluates a GROQ expression even when no document matches.

Lists are sorted by _id and use keyset after plus limit 1-100, requesting one extra document to establish nextAfter.
Send that nextAfter with identical type/filters; there is no server cursor or snapshot guarantee if documents change.
Returned type/ID namespace/order are checked, and only metadata plus configured field aliases is returned.
The count operation is a separate aggregate query and may reflect a different instant from a preceding page.
Processing ms is retained when the provider supplies it; query text, source maps and sync tags are omitted.

HTTP failures, rate limits, invalid rich values, malformed envelopes and mismatched content fail explicitly with safe shared errors.
JSON is capped at 8 MiB, and no retry, polling, asset download or data export occurs.
The same definition audience can send native queries at the bound project/version base for any documents and perspectives the token can read.
Limit the token’s dataset and document permissions and select sites trusted with all readable content.

`test/sanity.test.ts` provides five synthetic registered-template tests for list/get/count wires, the published boundary, fixed origins, safe named filter values, keyset lookahead, projections and failures.
No live project/dataset, API token, draft, release or tenant query was accessed.
