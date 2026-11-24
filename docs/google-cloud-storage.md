# Google Cloud Storage report data

`googleCloudStorageProvider` from `src/extensions/google-cloud-storage/operations.ts` exposes `google-cloud-storage.objects.list`, `google-cloud-storage.objects.get` and `google-cloud-storage.reports.read`.
This is a Data App integration with a separate definition and IAM identity, not the service installation's Files storage subsystem.
It uses the current [Cloud Storage JSON API v1](https://docs.cloud.google.com/storage/docs/json_api) at the fixed `https://storage.googleapis.com/storage/v1` base.
No operation writes/deletes objects, creates signed URLs, changes ACLs or returns media links.

## Credentials and fixed bucket

The `google-cloud-storage` template reuses TDAS's Google service-account JSON import and RS256 JWT bearer token exchange at `https://oauth2.googleapis.com/token`.
Import the intended account's JSON through the normal sealed credential flow; private keys, client email/key ID and access tokens are not Data App inputs or results.
The template requests only `https://www.googleapis.com/auth/devstorage.read_only`, as documented by [Cloud Storage scopes](https://docs.cloud.google.com/storage/docs/oauth-scopes).
Access expiry follows `expires_in`; the service account obtains another scoped token instead of using a refresh-token grant.
There is no domain-wide delegation, user impersonation, STS or live token exchange in the provider tests.
A separately configured compatible authorization-code connection can use these operations, but no user OAuth template is added here.

Grant `storage.objects.list` and/or `storage.objects.get` on the intended bucket, for example with an appropriately scoped Storage Object Viewer role.
OAuth scope does not grant IAM access.
Use IAM conditions for object-prefix read restrictions where applicable, remembering that object listing permission is a bucket-level capability and named prefix filtering does not shrink native IAM authority.
No getIamPolicy, bucket administration or write permission is needed.
Requester-pays billing overrides, customer-supplied encryption keys and arbitrary custom endpoints are outside this package.

Configure the operator options once:

```json
{
  "bucket": "report-bucket",
  "prefix": "reports/customer/",
  "columns": ["region", "amount"],
  "maxRows": 1000,
  "maxBytes": 2097152
}
```

The nonempty prefix must end in `/` so `reports/customer/` cannot accidentally match `reports/customer-other/`.
Callers cannot select another bucket, prefix, project/billing context, URL or credential.
Object names must use literal nonempty segments without dot/dot-dot traversal, backslashes, literal percent encodings, query/fragment delimiters or control characters.
They must remain under the configured prefix before any request is sent and are then encoded as one object path component.
Directory marker names can appear in listings, but report reads require a non-directory object name.
Objects outside this initial literal-name subset fail explicitly rather than being silently omitted from a listing.
Native API routing retains the underlying credential's full IAM authority.

## Metadata, generations and reports

[Object listing](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/list) returns a native opaque `nextPageToken`; pass it back as `pageToken` with the same inputs and definition.
`maxResults` is locally bounded from 1 to 1,000, defaulting to 100.
An empty page can still carry a continuation, and absence of the token ends that listing.
`versions: true` includes noncurrent generations where enabled; soft-deleted objects and restore flows are outside this contract.
Listing and [object metadata](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/get) retain names, bucket, generation/metageneration, decimal-string sizes, timestamps, content metadata, storage class, ETag and available CRC32C/MD5 checksums.
ACLs, owners, arbitrary user metadata, encryption keys, self/media links and signed URLs are omitted.

`reports.read` first reads metadata, then reads `alt=media` at that exact generation with `ifGenerationMatch`.
It does not follow a metadata link or redirect and cannot silently switch to a newer object's contents.
A missing/expired generation, precondition failure or denied read remains an explicit upstream failure without replay.
The service rejects stored/transfer content encodings other than identity to avoid decompression/transcoding ambiguity.
It checks actual byte length against the pinned metadata and verifies CRC32C and MD5 when supplied.
`checksumVerified` is false when neither checksum was available, not an invented integrity guarantee.
ETags/generation/metadata alone are not treated as a replacement for checksum verification.

The report must be a complete UTF8 comma-delimited CSV with a header or a JSON array of row objects.
Only operator-selected columns are returned, in configured order.
CSV keeps quoted commas/newlines and every cell as a string, including leading zeros, decimal precision and formula-looking text; the provider never evaluates spreadsheet formulas.
JSON preserves selected nulls and structured values but rejects non-finite numbers and unsafe integer precision instead of returning silently rounded integers.
Represent exact decimals/large integers as strings in JSON reports.
Missing columns, duplicate/invalid CSV headers, ragged rows, invalid UTF8, deep JSON, malformed JSON/CSV and over-limit reports fail as whole-report errors.
Selecting a structured JSON field authorizes its subtree; projection is not recursive PII redaction.
The shared parser defaults to 2 MiB/1,000 rows and supports explicit bounds up to 8 MiB/10,000 rows; it never returns a truncated success.
Downloads are internal authenticated object reads only, not a generic binary proxy.

## Verification and limits

Listing requires one request, metadata requires one, and report reads require two.
There is no automatic pagination, background refresh or replay.
HTTP429 retains valid whole-second Retry-After; permission/version errors preserve upstream status without raw provider diagnostics.
Reads can incur Cloud Storage operation, retrieval and network charges, and IAM/prefix selection does not imply free access.
`node --test test/google-cloud-storage.test.ts` checks discovery/template scopes, exact requests, generations, prefix/traversal boundaries, checksums, CSV/JSON projection, unsafe precision, incomplete/oversized data and throttling using synthetic responses.
No live service account, bucket, object or charge was used.
