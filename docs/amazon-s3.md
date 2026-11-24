# Amazon S3 report reads

`amazonS3Provider` provides ListObjectsV2, HeadObject and bounded GetObject report reads for one operator-selected commercial regional general-purpose bucket.
The `amazon-s3` template uses sealed structured AWS static credentials and the `aws-s3-read` placement, which signs only permitted native GET/HEAD requests.
Import the access key ID, secret access key and optional STS session token using the service's credential interface, never through Data App inputs, binding options or source code.
STS credentials expire; this static preset does not assume a role or refresh an expired session automatically.
Ownership can be personal or deliberately shared according to the application's credential policy; each viewer's effective authority follows the selected connection.

Before saving, replace the template's example bucket URL with exactly `https://BUCKET.s3.REGION.amazonaws.com` and set its placement `bucket` and `region` to the same values.
For example, the structural shape for an operator-owned bucket is `https://<your-bucket>.s3.us-east-1.amazonaws.com`.
Do not use the angle-bracket string as an endpoint.
The bucket must be a valid 3-63 character lowercase DNS label without dots or reserved S3 prefixes/suffixes.
Only commercial regional virtual-hosted general-purpose buckets are supported, including the regional `us-east-1` endpoint.
Directory buckets/S3 Express, access points, Object Lambda, acceleration, dualstack, website/custom endpoints, path-style addressing, GovCloud and China partitions are outside this preset.
The native exact-host allowlist and signing placement enforce bucket/region authority even if package options are misconfigured.
IAM and bucket policies remain authoritative; named prefix and projection constraints do not replace an IAM policy or restrict other native reads authorized by that policy.

Bind these operations with fixed options `{bucket, region, prefix, columns, maxRows, maxBytes, requestChecksums}`.
`prefix` must be a nonempty literal folder prefix ending in `/`, such as `reports/`.
`columns` is an ordered unique projection of 1-100 column/property names.
`maxRows` defaults to 1,000 and cannot exceed 10,000; `maxBytes` defaults to 2 MiB and cannot exceed 8 MiB.
`requestChecksums` defaults to false; true sends `x-amz-checksum-mode: ENABLED` on HEAD/GET and can require additional KMS permissions.
Object paths reject traversal, empty segments, backslashes, control characters and literal `%`, `?` or `#` characters.
This intentionally supports a narrower key subset than S3's complete key space.

| Operation | Request and result |
| --- | --- |
| `amazon-s3.objects.list` | One ListObjectsV2 page under the fixed prefix, 1-1,000 keys, projected identity/storage/checksum metadata |
| `amazon-s3.objects.metadata` | HEAD for one object and optional versionId; selected identity, size, content headers and checksums |
| `amazon-s3.reports.read` | One full conditional GET for a required observed ETag, optional versionId and explicit CSV/JSON/NDJSON format |

```ts
const page = await service.capability<{
  items: { key: string; etag: string; size: string; lastModified: string }[];
  isTruncated: boolean; nextContinuationToken: string | null;
}>("amazon-s3", "amazon-s3.objects.list", { maxKeys: 100 });
const metadata = await service.capability<{etag:string; versionId?:string}>(
  "amazon-s3", "amazon-s3.objects.metadata", {objectName:"reports/monthly.csv"},
);
const report = await service.capability("amazon-s3", "amazon-s3.reports.read", {
  objectName: "reports/monthly.csv", etag: metadata.etag, format: "csv",
  ...(metadata.versionId ? {versionId: metadata.versionId} : {}),
});
```

The [ListObjectsV2 reference](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html) defines opaque continuation tokens and warns that even HTTP 200 can contain invalid XML.
The parser uses maintained `saxes`, bounded UTF-8 bytes/tree depth/node counts, rejects DTDs and invalid XML, decodes `encoding-type=url` keys, and validates bucket, prefix, key counts and truncation state.
Only the opaque `nextContinuationToken` is returned; use it with the same binding and request settings for the next page.
No returned URL is followed, no owners or arbitrary object metadata are returned, and the list does not request a delimiter or version history.
Pages are not an extraction snapshot; concurrent changes can affect a multi-page report.
Reconcile by key plus observed ETag and, where available, immutable versionId.
List results can contain folder-marker keys ending in `/`; these are not automatically parsed as reports.
The list XML has a separate 2 MiB decoded ceiling.

The [HeadObject reference](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html) explains that missing-object status can be 403 or 404 depending on ListBucket permission, and HEAD errors are generic.
An authorization failure must not be interpreted as an empty report.
The [GetObject reference](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html) defines If-Match and versionId reads.
Each report GET sends the exact observed ETag in `If-Match`, validates the returned ETag and requested versionId, and rejects partial-content 206 responses.
A 412 precondition failure requires deliberate metadata refresh/reconciliation, never an automatic replay.
Version-specific reads need `s3:GetObjectVersion`; current reads/HEAD normally need `s3:GetObject`, and listing needs `s3:ListBucket`.
Use bucket-policy/IAM `s3:prefix` conditions for listing plus resource-level object-prefix restrictions for reads.
KMS-encrypted objects require the applicable decrypt/key-policy authority; checksum mode can need further KMS permissions.
Archived objects may need an out-of-band restore before reading, and SSE-C keys, restore requests, Requester Pays and writes are outside the named operations.

ETag is an opaque material identity/precondition, not a general-purpose MD5 checksum; multipart and encryption semantics make that assumption unsafe.
The package retains algorithm-specific checksum headers and `FULL_OBJECT`/`COMPOSITE` type separately.
For `FULL_OBJECT`, CRC32, CRC32C, SHA1, SHA256, SHA512 and MD5 headers are recomputed over the received complete bytes and mismatches fail.
CRC64NVME and XXHASH64/XXHASH3/XXHASH128 are retained but not locally verified.
Composite checksums and checksums without an explicit full-object type are also unverified; they are not compared to a naive whole-body hash.
`verifiedAlgorithms` and `unverifiedAlgorithms` expose that distinction, and an empty verified list makes no checksum-verification claim.
The service does not manufacture a checksum from ETag or claim that a conditional read alone verifies stored content integrity.

CSV parses quoted cells/newlines and returns cells as strings.
JSON must be an array of objects; NDJSON must contain one JSON object per nonblank line, with an optional final newline.
All formats require the configured columns/properties in every row and fail rather than silently truncating extra rows.
JSON/NDJSON projected values retain null and nested JSON, reject excessive depth and unsafe integer precision, and keep column order fixed.
Keep exact money/large identifiers as strings in source reports.
BOM-prefixed UTF-8 is accepted; invalid UTF-8, compressed Content-Encoding, oversized/truncated bodies and invalid reports fail without returning partial rows.
Custom object metadata, replication/KMS identifiers, redirect locations and signed URLs are excluded from outputs.
Each named invocation makes one upstream request with no automatic retry.

For a native bounded stream use `service.fetch("amazon-s3", "/reports/monthly.csv", {method:"GET", headers:{"If-Match": observedEtag}})` against the saved exact bucket.
Consume or cancel the returned Response body deliberately, check its status and apply independent byte/schema limits.
Native GET/HEAD uses the same IAM credentials and exact signed bucket authority; it does not apply the named binding's table projection or prefix constraint.
Do not treat manual redirects as permission to follow another bucket/host or forward credentials.
There are no presigned URLs or remote writes in this package.

Fixture tests cover native paths/query encoding, discovery, XML entities/DTD/malformed/duplicate data, opaque paging, fixed prefix, version/ETag identity, selected metadata, CSV/JSON/NDJSON projection, full/composite checksum semantics and failure bounds.
The GCS and Azure report suites were also run after extending the shared parser with NDJSON.
No live S3 request, AWS credential, billable account action or bucket mutation was used.
