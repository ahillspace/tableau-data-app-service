# Files

Files is an optional TDAS service for workspace-scoped file objects.
It reuses the existing Storage workspace authority, Tableau caller identity, and TDAS service discovery.

## Configuration

Files requires Storage to be configured and available.
Select exactly one backend with `FILES_BACKEND`, which accepts `s3`, `gcs` or `local`.
Mixing S3, GCS and local settings is rejected.
Misconfiguration makes the Files service unavailable without stopping unrelated TDAS routes.
Discovery availability reports configured Files routes and working workspace authority; it is not an object-store health probe.
Backend outages are reported by the attempted object operation.
A missing or inaccessible local root fails listing and bucket lookup with a backend error instead of returning an empty workspace or a missing bucket.
An absent bucket on the original readable, traversable root still returns not-found.
Local Files retains the root identity checked during startup configuration and compares it at write-batch entry, before listing and after a successful reference read.
If one of those checks observes a different directory, the operation returns a backend error, including before the first Files request.
Restore the intended volume before retrying, or restart the service against an intentionally replaced volume.
These checks do not make filesystem mount changes atomic with an operation.
Marker reads do not require a writable root, so existing data remains readable when a local volume is read-only.
When Files is disabled, Storage workspaces and data remain unchanged.

### S3

Configure one private S3-compatible bucket and server-side credentials:

- `FILES_S3_ENDPOINT`
- `FILES_S3_REGION` (default `us-east-1`)
- `FILES_S3_BUCKET`
- `FILES_S3_ACCESS_KEY_ID`
- `FILES_S3_SECRET_ACCESS_KEY`
- `FILES_S3_SESSION_TOKEN` (optional)
- `FILES_S3_FORCE_PATH_STYLE` (default `true`)
- `FILES_S3_CA_CERT` (optional PEM or file path)

When no `FILES_BACKEND` is set, any `FILES_S3_*` setting selects S3.

### GCS

GCS uses a Google Cloud Storage bucket as the object store, and the TDAS installation can run on any host that reaches the XML API endpoint.
The bucket must already exist before Files is configured.
Create an HMAC key for a service account with read, write, list and delete grants on objects in that bucket.

Set `FILES_BACKEND=gcs` and supply the following three variables.

- `FILES_GCS_BUCKET`
- `FILES_GCS_ACCESS_KEY_ID`
- `FILES_GCS_SECRET_ACCESS_KEY`

The HMAC access ID is used exactly as supplied.
The endpoint is fixed to `https://storage.googleapis.com` and the region is fixed to `auto`.
GCS uses path-style requests and accepts no endpoint, region, session-token or CA setting.
GCS requests are signed with Google's `GOOG4-HMAC-SHA256` HMAC scheme and carry only native `x-goog-*` headers.
Cloud Storage refuses `x-goog-*` headers on `AWS4-HMAC-SHA256` requests and ignores `If-None-Match`, so a create-only write cannot be expressed through AWS signing.
When no `FILES_BACKEND` is set, any `FILES_GCS_*` setting selects GCS.

### Local

Local Files stores ordinary private files in one persistent directory on the TDAS host or a mounted volume.
Set `FILES_BACKEND=local` and `FILES_LOCAL_ROOT` to an absolute directory path.
The directory must exist at startup and be readable, writable and traversable by the TDAS process.
When no `FILES_BACKEND` is set, `FILES_LOCAL_ROOT` selects local.
Mixing local settings with S3 or GCS settings is rejected.

Deploy one TDAS API instance against one local root because the short commit section that reclaims replaced files coordinates inside that process.
The local root must not be shared with another API replica or another service.
A Heroku dyno's local disk is ephemeral, so a Heroku deployment must use a persistent filesystem add-on or choose S3 or GCS instead.
Mount the persistent volume before the TDAS process starts.
Keep the directory owned by the service account and do not grant access to other users.
Back up the root with the volume's normal snapshot or file backup mechanism so payload files and their small reference files are restored together.
Empty per-object directories are reclaimed after deletion or an interrupted upload, while active uploads retain their staging directory.
Before admitting its first write, a Local Files instance removes unreferenced payloads and temporary references left by an earlier process.
Later per-key reclamation also removes unreferenced payloads after interrupted removal, while preserving the committed reference and in-flight uploads.
Cleanup lists a key directory before reading its reference.
If that snapshot names a reference that cannot be read, cleanup preserves the payloads for a later attempt.
Listings verify the observed root identity, only read references and do not require permission to reclaim empty directories.
Already empty legacy object directories can remain until a write or delete touches their key.
The on-disk layout is private to the implementation and has no archive format or user-serviceable files.
Workspace and signed downloads return `502 files-backend-error` when a committed local reference exists but its payload cannot be opened or its opened file size differs from the reference.
The size check detects existing truncation before download headers are sent; it does not make external changes to the open file atomic with streaming.
An object with no committed reference on the available original volume returns `404 files-not-found`.
Restore the volume or recover missing payloads from a consistent backup before retrying the download.

## Workspace model

Buckets are logical names inside a Storage workspace.
New bucket names cannot be `.` or `..`.
For existing dot-only buckets, use the reserved HTTP path aliases `~.` and `~..`; the SDK applies these aliases automatically.
Legacy dot-only buckets reject new uploads.
On S3 and GCS, both legacy names support listing, authenticated download, signing and removal of existing objects.
On Local Files, the `.` bucket supports those same recovery operations; the `..` bucket can be listed, but the original local key validation never supported objects beneath it, and object access remains unsupported.
TDAS stores objects in the operator-configured private bucket under workspace-scoped keys.
S3 and GCS uploads validate the complete workspace-prefixed object key against the 1024-byte UTF-8 limit before sending it to the backend.
Local Files retains its existing logical path limit.
Objects are not addressable across workspaces through TDAS routes.
New uploads must not end their object path with a slash or contain a standalone `.` path segment.
Existing dot-segment objects remain available through authenticated download, signing and remove.
Existing trailing-slash objects remain readable through authenticated download and removable by their exact path.

After [service admission](identity.md#service-admission), workspace routes use the Storage access model.

- owner: create buckets, upload, download, list, remove, sign
- editor: create buckets, upload, download, list, remove, sign
- reader: download, list, sign

Workspace retirement and purge are governed by Storage.
Files enforces workspace authority on each bucket and object route and stores objects under workspace-prefixed keys in the private bucket or local root.
It does not yet delete object bytes during Storage workspace purge/retirement; operators should treat object cleanup as a lifecycle follow-up.
Signed URLs accept `expiresIn` from 1 through 604800 seconds (seven days).
TDAS checks the expiry and the workspace's current state on each signed download.

Listings return `last_accessed_at: null` because Files does not track reads.
Local replacements preserve the original creation timestamp.
Remote listings expose provider modification time as `updated_at` and return `created_at: null` because the provider listing does not establish original creation time.

## HTTP routes

Uploads preserve the complete validated media type, including parameters such as charset and multipart boundary, whether supplied in `contentType` or the Content-Type header.
Semicolon-separated parameter segments may be empty, as RFC 9110 permits.
Each nonempty parameter requires a name and a token or properly closed quoted value; malformed parameters fail instead of being silently discarded.
Upload options are validated together; `upsert` accepts only `true` or `false`, and malformed or repeated scalar options return field errors.

The workspace routes below require `Tableau-Service-Authorization: Bearer <session>`.

- `POST /v1/storage/workspaces/:id/files/buckets` body `{ "name": "assets" }`
- `GET /v1/storage/workspaces/:id/files/buckets`
- `POST /v1/storage/workspaces/:id/files/buckets/:bucket/objects?path=<path>&upsert=false&contentType=...&cacheControl=3600`
- `GET /v1/storage/workspaces/:id/files/buckets/:bucket/objects?path=<path>`
- `POST /v1/storage/workspaces/:id/files/buckets/:bucket/list` body `{ "prefix": "", "limit": 100, "offset": 0, "search": "" }`
- `POST /v1/storage/workspaces/:id/files/buckets/:bucket/remove` body `{ "paths": ["a.txt"] }`
- `POST /v1/storage/workspaces/:id/files/buckets/:bucket/sign` body `{ "path": "a.txt", "expiresIn": 60 }`

On every backend, `GET /v1/files/download/{recordId}?token=<sealed-grant>` redeems a [signed download link](#signed-download-links) on the TDAS origin.

If Files cannot mount its workspace routes because its configuration or Storage authority is unavailable, operators can read the reason at `GET /v1/admin/files`.
For a mounted service, check `GET /v1/discovery` with a bearer for the Files state and available actions.

SDK Files results return the base SDK's `ServiceError` on failure, and preserve the original instance for service errors.
Serve the optional Storage module alongside its matched base SDK module; it imports that module by the relative `./index.js` URL.
Transport or response-decoding failures use `files-request-failed` with status 0; an interrupted upload may already have committed, so check its outcome before retrying.

## Supabase-shaped SDK

The optional Storage SDK module is served at `/v1/tools/sdk/storage.js` with `/v1/tools/sdk/storage.d.ts`.
Because the Storage SDK includes Files types, also fetch `/v1/tools/sdk/files.d.ts` alongside the Storage declaration for out-of-repo typechecking.
Keep all self-hosted SDK modules and declarations on the same release as the server and retain the relative base-module import.
See [upgrade guidance](running.md#upgrade-the-server-and-browser-clients).


```ts
import { workspace } from "/v1/tools/sdk/storage.js";

// Reuse the Service instance signed in by the app's sign-in button.
const files = workspace(service, workspaceId).files;
await files.createBucket("assets");
const bucket = files.from("assets");

await bucket.upload("reports/q1.csv", file, { upsert: false, contentType: "text/csv", cacheControl: "3600" });
await bucket.download("reports/q1.csv");
await bucket.list("reports/");
const signed = await bucket.createSignedUrl("reports/q1.csv", 60);
await bucket.remove(["reports/q1.csv"]);
```

Supported upload options are `upsert`, `contentType`, and `cacheControl`.
Default upload rejects an existing object; `upsert: true` replaces it.
The S3 path sends `If-None-Match: *` and the GCS path sends `x-goog-if-generation-match: 0` on a natively signed request for no-upsert uploads and bucket creation.
S3 and GCS map the provider conflict to TDAS `400 files-already-exists`.
Local publishes a fully streamed file and its small reference with an atomic link when no previous reference was observed and an atomic rename for replacements.
If an upsert observes no previous reference but one reappears before publication, the upload returns a backend error and preserves that reference so the caller can retry.
A local upload that fails before publication leaves the old object intact.
A filesystem error during local publication can return `502 files-backend-error` after the new object has committed.
A create-only publication can also return `400 files-already-exists` after the new object has committed.
Check the object before retrying when publication was interrupted or its result is uncertain.
Reference-aware cleanup preserves the published payload even when the publication result is uncertain.
After publication, a cleanup failure does not turn the committed upload into an error.
After initial recovery, later writes on the running instance retry cleanup for affected keys under the same per-key coordination as publication.
Each write attempts one pending key, and a persistent cleanup fault does not fail an unrelated write on that instance.
An I/O fault during initial recovery can still fail the first writer.

Local removal confirms an absent reference by checking the observed root identity and verifying that the reference is still absent.
A reference that reappears during removal's absence check returns a backend error, so the caller can retry against the restored volume.
A read-only listing can omit a concurrently created reference.
A bucket lookup can report not-found if creation completes after its read.
If a known reference cannot be removed, the operation fails without deleting its payload.
A reference unlink error can follow a completed unlink, so later writes retry reference-aware cleanup while preserving any live reference and active uploads.
A batch failure may leave earlier objects removed.
After restoring the volume, retrying the same removal is safe.

## Signed download links

Only a workspace reader, editor or owner can create a signed link.
The link grants read access to one object key until expiry, even for a recipient with no workspace grant.
It gives no access to other files or the workspace API.
Keep the full URL private.
TDAS binds the sealed grant to the record ID under a dedicated Files purpose and keeps the proof out of logs.
The object path is sealed inside the link, so it is not visible in the URL and a dot segment is never normalized away.
TDAS streams the object from the backend and checks the current [admission policy](identity.md#service-admission) on every redemption, including links issued before a policy change.

- **Default access** allows anyone with an unexpired link to download without signing in.
- **Restricted access in a browser** requires an admitted recipient.
  Open the link in a top-level tab so TDAS can use its sign-in cookie or start Tableau sign-in.
  A one-time, browser-bound transaction keeps the original download target on the server and returns the browser to that link without sending the grant to Tableau.
- **Restricted access from a client** requires `Tableau-Service-Authorization: Bearer <viewer-bearer>` on the request to the TDAS URL.
  A missing bearer returns JSON 401 without a redirect and an operator bearer returns `403 app-session-required`.

Admission denial returns `403 admission-denied` and an unavailable decision returns `503 admission-unavailable`.
Both the link expiry and workspace state still apply.
An unexpired link returns `409 storage-workspace-inactive` while its workspace is suspended or archived and works again if the workspace returns to active.
A retired or missing workspace returns `404`.
An expired link returns `403 files-download-invalid` regardless of workspace state.
The attachment uses the object's last path segment as its name, with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
For `Sec-Fetch-Dest: document`, a service page names the file, starts the download by adding `download=1` to the same link and provides a retry link.
TDAS checks access again on the transfer request.
Refused navigations show an error page and direct requests get JSON errors.
A last segment of `.` or `..`, or an empty one, is named `download`.
On Local Files a link to an object in the legacy `..` bucket can be issued, but it answers `404` like any other access to that bucket.

### Upgrade behavior

Local Files links issued before an upgrade retain their original expiry and are subject to the current admission and workspace checks.
Existing provider-signed S3 and GCS URLs still go directly to the provider, which applies its own credential, object and expiry checks.
TDAS cannot restrict or revoke those older provider URLs.
Before relying on restricted access for all outstanding links, wait for the last provider URL to expire or verify revocation at the provider.
Transfers that have already started can finish.

### Remote transfers

S3 and GCS stream object bodies on their own bounded connection pool, separate from the pool for bucket checks, listings, uploads and removals, so slow downloads cannot hold back the rest of the API.
Requests beyond a pool's bound wait for a free connection.
A connection to the store that is idle for two minutes is closed, which ends a stalled download rather than holding its connection.

## Deviations

- Buckets are explicit TDAS logical buckets backed by markers in the private object store or local root, not Supabase bucket management API parity.
- The SDK is exposed as `workspace(service, workspaceId).files.from(bucket)` from the existing Storage SDK module, keeping Files optional and workspace-scoped.
- S3 and GCS upload bodies are streamed from the request payload when `Content-Length` is known; unknown-length streaming bodies are not a supported v1 upload mode on those backends.
- Local uploads and downloads always stream through ordinary files and a small reference file, with no new runtime dependency.
- Authenticated TDAS download responses use `Cache-Control: no-store` to avoid shared-cache leaks; object `cacheControl` is preserved on the stored object.
- Bearer downloads also use `Cache-Control: no-store`, because a cached response would outlive its expiry.
- Signed links always download as a non-executable `application/octet-stream` attachment rather than rendering inline with the object's content type, and they do not support `Range` requests.
- List uses S3 delimiter semantics and includes direct folder rows alongside direct object rows; folder rows are named without a trailing slash.
- Object IDs in responses are stable workspace/bucket/path-derived IDs; ETag is exposed in metadata when available.
