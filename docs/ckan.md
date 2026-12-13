# CKAN public catalog and DataStore reporting

The `ckanProvider` package provides read-only Action API v3 operations for one operator-selected HTTPS catalog origin.
The `ckan` template uses the public `https://demo.ckan.org` catalog and no credentials.
Replace the definition host and each binding's `catalogOrigin` together for another catalog.
The native router's exact-host allowlist is authoritative; a binding cannot grant access to a different host.
Catalogs deployed under a URL prefix are outside this package's origin-only contract.
Private catalogs can use a separate static definition with the documented `Authorization` header and a sealed CKAN API token; the public template grants no private access.
Shared ownership is appropriate for public data; personal/static authority depends on the catalog and token.

| Operation | GET action | Purpose |
| --- | --- | --- |
| `ckan.datasets.search` | `package_search` | Search and page compact dataset/resource metadata |
| `ckan.datasets.get` | `package_show` | Dataset metadata and resource IDs |
| `ckan.resources.get` | `resource_show` | Format and DataStore availability |
| `ckan.datastore.search` | `datastore_search` | Explicit selected fields, equality filters and bounded rows |

The [CKAN Action API](https://docs.ckan.org/en/2.12/api/) returns an envelope whose `success` must be true even on HTTP 200.
The [DataStore API](https://docs.ckan.org/en/2.12/maintaining/datastore.html#the-data-api) is distinct from linked resource files and must be enabled/populated by the catalog operator.
Resource URLs, download URLs, author emails and arbitrary metadata extensions are excluded from named metadata output and never followed.
Dataset notes remain catalog-authored text and should be rendered as untrusted content.
No SQL endpoint, file download, create/update or upload operation is included.

```ts
const datasets = await service.capability<{count:number;results:{id:string;resources:{id:string;datastore_active?:boolean}[]}[]}>(
  "ckan", "ckan.datasets.search", {query:"water",rows:20,start:0},
);
const resource = datasets.results.flatMap(d => d.resources).find(r => r.datastore_active);
if (resource) {
  const page = await service.capability("ckan", "ckan.datastore.search", {
    resourceId: resource.id, fields:["_id"], limit:100, offset:0, filters:{},
  });
  render(page);
}
```

Dataset search is ordered by `id asc`; keep query and rows unchanged and advance start by rows while below count.
DataStore requests are ordered by `_id asc`, use explicit fields and JSON-encoded equality filters, and cap limit at 1,000 and offset at 100,000.
Equality filters accept finite fractional numbers and safe integer numbers; send larger integer identifiers as strings.
Unsafe integer numbers fail input validation before any provider request.
DataStore record numbers that decode as integers outside JavaScript's safe integer range are returned as their original JSON numeric text, including inside structured values.
Safe integers and ordinary fractional numbers remain numbers.
Choose field API names from the catalog data dictionary or a native `datastore_search` schema request with `limit=0` before selecting the needed data fields.
The catalog may cap the requested limit; its effective `limit` is retained when supplied.
Advance offset by the returned row count and stop on an empty page, or when `total_was_estimated` is explicitly false and the next offset reaches `total`.
A short page alone does not prove completion, and an estimated total is not a completeness guarantee.
If continuing would require an offset above 100,000, report the scan as incomplete rather than requesting beyond the bound or claiming completion.
These are mutable offset scans, not snapshot cursors; concurrent catalog changes may move rows.
No page is automatically fetched and no request is retried.
Named JSON decoding is bounded at 8 MiB, including responses that exceed the row contract.

On 2026-11-24 a no-key public GET to `https://demo.ckan.org/api/3/action/package_search?rows=1` independently returned HTTP 200 and `success:true` with one dataset.
Fixture tests cover all four GET wire paths, filtering/encoding, projection, HTTP-200 action failures, malformed responses and rate limits.
`test/ckan-service.test.ts` exercises authenticated HTTP DataStore requests with synthetic provider data, including unsafe numeric filter rejection, exact string filters and distinct large record integers inside structured values.
This does not verify every deployment, extension, permission or DataStore resource.
