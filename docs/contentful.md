# Contentful published delivery reporting

`contentfulProvider` exports contentful.content-types.list, contentful.entries.list and contentful.entries.get.
Use `contentful-us-delivery-token` or `contentful-eu-delivery-token` for the exact `https://cdn.contentful.com` or `https://cdn.eu.contentful.com` destination.
The provider serves Content Delivery API reads, not Content Preview or Content Management API.
Use a production delivery token limited to the selected space/environment; the engine seals it and places it in the bearer Authorization header.
No access_token URL parameter is used.
See [Delivery API introduction and authentication](https://www.contentful.com/developers/docs/references/content-delivery-api/overview/).

Bind region, spaceId and environmentId in operation settings.
If using an environment alias, understand that its target can change without a Data App configuration change; use an immutable environment ID when that distinction matters.
Inputs cannot select another space, environment, preview host or credential.
These settings constrain the named workflows.
No management permission, OAuth flow or mutable content API is added.

Configure contentTypes as `{id, fields}` entries containing only the scalar business fields needed for reporting.
The default list is empty and denies entry reads until configured.
Content-type discovery is independently available to inspect model IDs, field names/types and localization/required flags; validations, field defaults and other model configuration are omitted.
The documented route is `/spaces/{space}/environments/{environment}/content_types`; see [content model delivery](https://www.contentful.com/developers/docs/references/content-delivery-api/content-types/get-the-content-model-of-a-space/).

Entry reads target the entries collection with content_type and select only sys plus the approved fields.
Linked-entry expansion is disabled with include=0.
An entry lookup uses a sys.id equality collection filter so the same field projection applies; a missing or unpublished entry returns an empty items array rather than an invented document.
Returned IDs/content types are checked, and metadata is projected to ID/type, dates, locale and content-type identity.
See [CDA search/select parameters](https://www.contentful.com/developers/docs/references/content-delivery-api/search-parameters/).

The supported field contract is a scalar string/number/boolean/null or an array of at most 100 scalars.
Strings are limited locally to 32,768 characters.
Rich Text, reference objects, arbitrary JSON, asset files and wildcard locale maps are not part of this contract and fail if selected; choose a reporting-friendly scalar field instead.
No link or asset URL is fetched, and unused rich text is not requested.
An optional exact locale selects provider localization; the default is Contentful's default locale and fallback behavior.
Drafts and unpublished changes belong to Preview API and are outside the configured origins.

Lists accept skip 0-10,000 and limit 1-100 and return the native total, skip and limit.
When the next offset exceeds 10,000, the list returns the current page with `nextSkip` set to null.
If `skip + items.length` is less than `total` on that page, more items exist beyond the supported offset range.
Entry pages use stable sys.id ordering.
Offset pages are for bounded random access and do not provide snapshot consistency while content changes.
Contentful now documents cursor pagination for large traversals, but this package intentionally exposes bounded offset pages and never follows response URLs or claims a whole-space export.
See [pagination](https://www.contentful.com/developers/docs/references/content-delivery-api/overview/).

The shared reader bounds JSON to 8 MiB and never retries.
A 429 preserves Contentful's numeric X-Contentful-RateLimit-Reset hint without forwarding a raw error body.
Permission, malformed-data, oversized-page and mismatched-entry responses fail explicitly.
The CDN can serve cached published content; this package does not claim immediate consistency after publishing.
The definition audience can use native reads at the configured regional delivery origin to retrieve published entries and fields beyond the named projection.
Limit the delivery token to the intended space and environments, and choose sites trusted to read that content.

`test/contentful.test.ts` covers both regions with synthetic registered-template tests for projected entry/model reads, lookup and paging behavior, rich-object rejection, wrong types and failure statuses.
No actual space, environment, token or published entry was accessed.
