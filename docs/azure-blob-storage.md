# Azure Blob Storage report data

`azureBlobStorageProvider` from `src/extensions/azure-blob-storage/operations.ts` exposes `azure-blob-storage.objects.list`, `azure-blob-storage.objects.get` and `azure-blob-storage.reports.read`.
This is a dedicated Data App provider with its own definition and access identity, separate from the installation's Files subsystem.
All named operations are read-only; they do not upload/delete blobs, mint SAS, change metadata or follow returned URLs.

## Tenant, credentials and fixed container

The `azure-blob-storage` template uses a shared Microsoft Entra service principal and standard confidential client-credentials token acquisition.
Replace `YOUR_TENANT_ID` with the literal tenant UUID associated with the storage subscription in `https://login.microsoftonline.com/YOUR_TENANT_ID/oauth2/v2.0/token`.
Set the application client ID and seal its client secret through the normal operator credential flow.
Use `https://storage.azure.com/.default` as the token scope and grant Storage Blob Data Reader at the intended container or an equivalently narrow custom RBAC role.
The scope selects the Storage resource; it does not grant RBAC data access or require a Graph application permission.
Access expiry follows `expires_in`, and client credentials reacquires tokens rather than using a refresh-token grant.
The package does not load environment credentials, implement managed-identity acquisition or reuse a Tableau/Microsoft subscription login token.
A separately configured compatible delegated connection can use the operations with the Storage delegated scope and the user's RBAC permissions, but no additional delegated template is supplied here.

The [official Entra authorization contract](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory) requires Bearer authorization and a supported `x-ms-version`.
The package pins `2026-04-06`, identified as the fully deployed baseline by the [current versioning guidance](https://learn.microsoft.com/en-us/rest/api/storageservices/versioning-for-the-azure-storage-services), rather than selecting a partially deployed or beta version automatically.
The template accepts only the intended public Azure Blob account/container base, for example `https://reportaccount.blob.core.windows.net/reports`.
Replace both template placeholders before enabling a connection and set matching operator options:

```json
{
  "account": "reportaccount",
  "container": "reports",
  "prefix": "reports/customer/",
  "columns": ["region", "amount"],
  "maxRows": 1000,
  "maxBytes": 2097152
}
```

No viewer account/container/prefix/tenant, endpoint, credential, key, SAS or header override is accepted.
Only standard public Azure account names and literal lowercase container names are supported; custom domains, sovereign clouds, secondary endpoints, emulators and `$root`/special containers are outside this contract.
The exact definition base and operation options must match, and the outbound router enforces that destination.
A bearer challenge or response header cannot redirect token acquisition to another authority.
The native router retains the credential's underlying RBAC access; named prefix projection is not a substitute for container/RBAC isolation.

## Object listing, versions and metadata

[Blob listing](https://learn.microsoft.com/en-us/rest/api/storageservices/list-blobs) uses `restype=container&comp=list`, the fixed prefix, optional native marker and a local maxresults bound from 1 to 1,000.
`versions: true` requests native versions; returned VersionId/IsCurrentVersion values remain explicit.
Snapshots, deleted/uncommitted blobs, tags, application metadata and copy-source URLs are not requested or returned.
XML parsing uses a bounded UTF8 input and the maintained saxes parser, rejects DOCTYPE/DTD/external entity declarations, and validates the exact account/container/prefix envelope.
Predefined XML entities are decoded normally, and encoded Name elements are decoded once before path validation.
Malformed/incomplete XML or an unexpected source fails rather than appearing to be an empty list.
An empty page can still contain NextMarker; only an empty marker ends enumeration.
Continue with unchanged options and version flags; a repeated marker is an explicit error.
No marker is interpreted as a URL and no page is fetched automatically.

[Get Blob Properties](https://learn.microsoft.com/en-us/rest/api/storageservices/get-blob-properties) uses HEAD, optionally selecting one `versionId`.
The projection retains only name, decimal-string size, validated ETag, available content metadata, stored Content-MD5, version, type and last-modified information.
It omits arbitrary `x-ms-meta-*`, encryption keys, copy-source/SAS URLs, request authorization, access-policy data and other headers.
Headers are untrusted: duplicate identity/length headers, invalid ETags, malformed version IDs and unusable metadata fail explicitly.
The package does not request customer-provided encryption keys or expose Shared Key/SAS authentication.

Object names must remain under the nonempty slash-terminated prefix and consist of literal nonempty segments without dot/dot-dot traversal, backslashes, literal percent encoding, query/fragment delimiters or control characters.
Segments are encoded individually, preserving the logical blob path without allowing path normalization to escape the container/prefix.
Directory markers can appear as metadata, while report reads require a non-directory name.
Unsupported names fail a listing explicitly instead of being silently skipped.

## Structured report reads

`reports.read` first gets HEAD properties, then calls [Get Blob](https://learn.microsoft.com/en-us/rest/api/storageservices/get-blob) with the exact returned version when available and `If-Match` for the validated ETag.
It checks returned ETag/version identity, actual byte length and optional stored MD5 against those properties.
Unversioned blobs are still conditional on the observed ETag; a concurrent edit causes HTTP412 rather than silently switching report contents.
`checksumVerified` is true only when a stored MD5 was present and matched; ETag equality alone is not claimed as cryptographic integrity.
Encoded/compressed payloads, partial HTTP206 ranges, malformed lengths and oversize data are rejected.
No Location, copy URL, SAS or other response link is followed, persisted or returned.

The shared object-report parser accepts a complete UTF8 CSV with a header or a JSON array of row objects and returns only operator-selected columns in configured order.
CSV handles quoted delimiters/newlines, preserves every cell as text and never executes formula-looking content.
JSON preserves selected nulls and structured values, but rejects non-finite numbers, unsafe integer precision and excessive nesting.
Use strings in source JSON for exact decimals and large integers.
Missing columns, duplicate/empty CSV headers, ragged rows, bad UTF8, malformed reports and byte/row limit violations fail the entire report; they never produce a truncated success.
Selecting a structured JSON field authorizes its complete subtree rather than recursively redacting it.
The default report bound is 2 MiB/1,000 rows, configurable up to 8 MiB/10,000 rows; metadata listing has an independent 2 MiB XML bound.

## Errors and verification

Metadata/listing use one request, while a report read uses HEAD plus one conditional GET.
There is no background refresh, replay or automatic paging.
HTTP429 preserves safe whole-second Retry-After; denied/archived/unavailable versions and HTTP412 remain upstream failures without raw XML diagnostics.
Storage operation, retrieval and network costs can apply to reads; RBAC and read-only setup do not imply free access.
`node --test test/azure-blob-storage.test.ts test/google-cloud-storage.test.ts` checks templates/discovery, exact protocol/headers, native paging/version identity, empty/entity/malformed XML, traversal/source bounds, metadata/header projection, CSV/JSON parsing, checksums, unsafe precision, concurrency failure and throttling using synthetic responses.
No live storage account, Microsoft tenant, SAS, blob, mutation or charge was used.
