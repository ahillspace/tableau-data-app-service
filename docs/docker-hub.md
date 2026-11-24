# Docker Hub public metadata

The `docker-hub` provider and preset expose anonymous repository and image-platform reporting from the fixed `https://hub.docker.com` API origin.
Bind the installed operations to an operator-selected `{"namespace":"library"}` or another public user/organization namespace.
No connected identity, Docker password, PAT, organization access token or registry token is requested or sent.
The usual TDAS definition audience, operation binding and caller authorization still apply.

| Operation | Modern Docker Hub v2 route |
| --- | --- |
| `docker-hub.repositories.list` | `GET /v2/namespaces/{namespace}/repositories` |
| `docker-hub.repositories.get` | `GET /v2/namespaces/{namespace}/repositories/{repository}` |
| `docker-hub.tags.list` | `GET /v2/namespaces/{namespace}/repositories/{repository}/tags` |
| `docker-hub.tags.get` | `GET /v2/namespaces/{namespace}/repositories/{repository}/tags/{tag}` |

Repository outputs retain public identity, status, description, aggregate pulls/stars, timestamps and supported content/media types where present.
An unexpected private repository record fails rather than entering a public output.
Tag outputs retain tag and repository numeric identities, digest, tag timestamps/status, native `full_size`, and each platform's architecture/OS/variant, digest, byte size, status and timestamps.
The package strips account permissions, creator/updater identities, full HTML descriptions, remote source data, arbitrary URLs and unknown fields.
Registry manifests, blob contents, image pulls, downloads, credentials, login/token acquisition and mutations are outside these operations.
A digest identifies content, but this package does not independently verify or download that content.

List inputs use `page` 1-10000 and `pageSize` 1-100 (default 25).
The result preserves the upstream `count` and one `results` page and normalizes a validated upstream next-page URL to `nextPage` or null.
Only exact fixed-origin, same-resource next URLs with the expected page size and consecutive page number are accepted; URLs are never followed or returned.
Pass the next page number to the same operation with the same page size and repository.
Null `nextPage` completes the inventory; there is no automatic pagination or snapshot-consistency guarantee while Hub data changes.
The shared JSON reader bounds a response to 8 MiB.
HTTP 429 propagates validated `Retry-After` seconds without retrying; HTTP 401/403/404 remain failures without falling back to login.
Docker Hub API per-minute rate limiting is separate from registry pull/download and anti-abuse limits.

## Public access evidence and private authentication boundary

Docker's current API reference is labeled `2-beta`.
Repository list/get documentation explicitly permits public anonymous access.
The tag operation pages list Bearer authentication, while unauthenticated GETs to both documented modern tag endpoints successfully returned public metadata during verification on 2026-11-24.
The package supports that observed public access only and reports authorization failure honestly if Docker later requires authentication.
The anonymous verification used `library` and `alpine`: repository list 715 bytes, repository metadata 5,811 bytes, tag list 5,636 bytes and `latest` tag 5,491 bytes, all HTTP 200.
No image was pulled and no credentials or private account were used.

Private metadata is not supported by this preset.
Docker documents exchanging username plus PAT, or an appropriately scoped organization access token, through its token endpoint to obtain a Bearer token; a raw PAT should not be mislabeled as the resulting Bearer credential.
Private listing also has scope-dependent filtering: an OAT without `scope-repository-list` may silently omit private repositories while returning HTTP 200.
No OAuth authorization-code/refresh lifecycle is established by this public package, and it does not reuse registry-login credentials.
An authenticated extension would need separate sealed acquisition/expiry handling and private-visibility tests rather than merely changing this anonymous definition to static Bearer.
Modern namespace routes are used deliberately because Docker documents legacy repository routes as unsupported for OAT authentication.

Automated tests check discovery, public-only projection, exact paths and credential omission, multi-platform fields, malicious/repeated pagination and permission/rate failures.
Sources: [Docker Hub API and authentication/rates](https://docs.docker.com/reference/api/hub/latest/), [namespace repository inventory](https://docs.docker.com/reference/api/hub/latest/operations/listNamespaceRepositories/), [repository metadata](https://docs.docker.com/reference/api/hub/latest/operations/GetRepository/), [tag inventory](https://docs.docker.com/reference/api/hub/latest/operations/ListRepositoryTags/), and [tag metadata](https://docs.docker.com/reference/api/hub/latest/operations/GetRepositoryTag/).
