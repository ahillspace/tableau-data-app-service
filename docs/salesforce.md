# Salesforce Platform REST

The `salesforce` template uses an External Client App and OAuth web server flow with S256 PKCE.
The `salesforce` package adds 13 named operations for versions, sObject metadata, SOQL, individual records and the Bulk API 2.0 query lifecycle.
This guide covers Salesforce Platform REST and Bulk API 2.0 Query.
Marketing Cloud and Data 360 have separate connection guides.
Each operation makes one upstream request without automatic retries.

## Verify a published Data App

Public release requires a live read from a published Tableau Cloud Data App against the intended Salesforce org.
Use an approved sandbox or developer org, a personal connection, and an existing test Account visible to the Salesforce user.
The read checks below leave Salesforce records unchanged.

1. The operator creates a definition from the `salesforce` template, sets its audience to the test Tableau site and replaces every `tenant.invalid` URL with the org’s exact My Domain origin.
   Register `{TDAS origin}/v1/oauth/callback` on the External Client App, configure its client ID and seal its client secret in TDAS.
   Grant the External Client App the `api` and `refresh_token` scopes and give the test user API access and read access to the test Account.
   See [connection setup](#external-client-app-and-connection-setup).
2. Open the **published** Data App as a viewer on that site with a fresh personal Salesforce connection.
   Use the installation’s browser SDK and its deployed definition ID throughout.
   Start `service.signIn()` from a Tableau sign-in button, then start `service.connect(definitionId)` from a separate button click.
   Complete consent on the intended Salesforce My Domain, return to the Data App and check that the personal definition shows **connected**.
3. In that Data App, run the following function with the signed-in SDK instance, the installed definition ID, and the 18-character ID of the approved test Account.
   Use a REST API version available in the org.
   The example defaults to `68.0`.
   Display the returned message only after both requests succeed.

```js
async function verifySalesforceRead(service, definitionId, testAccountId, apiVersion = "68.0") {
  if (!/^001[a-zA-Z0-9]{15}$/.test(testAccountId)) {
    throw new Error("Enter the 18-character ID of the test Account");
  }
  if (!/^\d+\.0$/.test(apiVersion)) throw new Error("Enter a Salesforce API version");
  const definition = await service.definition(definitionId);
  if (definition?.ownership !== "personal" || definition.status !== "connected") {
    throw new Error("Connect the personal Salesforce definition first");
  }

  async function read(path) {
    const response = await service.fetch(definitionId, `/services/data/v${apiVersion}/${path}`, {
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) throw new Error(`Salesforce returned HTTP ${response.status}`);
    return response.json();
  }

  const account = await read("sobjects/Account/describe/");
  if (account.name !== "Account" || !Array.isArray(account.fields) || !account.fields.some(field => field.name === "Id")) {
    throw new Error("The expected Account metadata was missing");
  }
  const query = new URLSearchParams({ q: `SELECT Id FROM Account WHERE Id = '${testAccountId}' LIMIT 1` });
  const page = await read(`query?${query}`);
  if (page.done !== true || page.totalSize !== 1 || page.records?.length !== 1 ||
      page.records[0].Id !== testAccountId) {
    throw new Error("The connected user could not read the expected test Account");
  }
  return "Account metadata and test Account read passed";
}
```

**Pass** when the published app completes personal OAuth and displays that success message.
Record the UTC date, deployed TDAS revision, test environment label, ownership, API version and pass or failure for sign-in, connection, describe and query.
Keep the Account ID, org identifiers, credentials and raw responses out of the release record.
If the read fails, keep the gate open and record the failing step and HTTP status or safe SDK error code.
For an expired session, follow the [refresh limitation](#refresh-limitation) before repeating the check.

This result covers personal OAuth and native Platform reads on the tested installation.
Track shared connections, named operations, writes, Bulk jobs and unattended refresh separately if claiming live coverage for them.
Salesforce documents the expected responses for [sObject Describe](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-describe.html) and [Query](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-query.html).

## Bind the tenant before connecting

Replace **every** `https://tenant.invalid` URL in the template before saving a usable definition.
That reserved placeholder cannot receive a real credential.
Use one exact Salesforce My Domain origin for the API host and OAuth authorization, token and revocation endpoints:

| Environment | Origin format |
| --- | --- |
| Production | `https://YOUR_DOMAIN.my.salesforce.com` |
| Sandbox with enhanced domains | `https://YOUR_DOMAIN--SANDBOX.sandbox.my.salesforce.com` |
| Developer org with the applicable domain format | `https://YOUR_DOMAIN.develop.my.salesforce.com` |

Copy the actual API/login My Domain from the org's configuration, not a Lightning UI hostname.
Salesforce also documents `login.salesforce.com` for production login and `test.salesforce.com` for sandbox login in [OAuth endpoints](https://help.salesforce.com/s/articleView?id=xcloud.remoteaccess_oauth_endpoints.htm&language=en_US&type=5).
This recipe deliberately uses the org-specific My Domain for OAuth as well as REST, so the installation does not select a tenant by trusting the token response's `instance_url`.
No wildcard hosts or dynamic provider-returned destinations are installed.
If an org uses another domain or cloud deployment, establish an explicit native definition and verify its endpoint contract separately.

Each named binding has `options.tenantOrigin` equal to that same exact API origin and an `apiVersion` of `66.0`, `67.0` or `68.0` (default `68.0`).
Named options accept only canonical HTTPS My Domain origins with no port, path, credentials, query or fragment.
The provider cannot compare these options with a definition's host list when registering a generic package.
The existing native router enforces the definition's host allowlist when the operation requests its selected host, so an option is not authority to send a credential to another tenant.
Keep one tenant per definition, configure its audience deliberately and match all its bindings to that tenant.
A binding option does not narrow all native traffic beyond the definition's existing host policy.

[Winter '27 ships API version 68.0](https://developer.salesforce.com/blogs/2026/10/developers-guide-to-the-winter-27-release).
Use `salesforce.versions.list` to inspect the versions the selected org actually supports before choosing a binding version.
The package pins a version and does not use the release-dependent `latest` alias.
Other versions remain available through native routing when the org supports them.

## External Client App and connection setup

Create an External Client App in Salesforce Setup with OAuth enabled, register the service's exact OAuth callback URL and enable the authorization-code/web-server flow.
Enable PKCE and require the client secret for web-server and refresh-token flows because the service is the confidential backend.
Use the consumer key as `authentication.clientAuthentication.clientId` and seal the consumer secret with the normal definition secret API.
The template sends client credentials in the form POST body to `/services/oauth2/token` and sends the resulting access token as a Bearer credential on API requests.
The browser Data App never receives those credentials.
See Salesforce's [web server flow](https://help.salesforce.com/s/articleView?id=remoteaccess_oauth_web_server_flow.htm&language=en_US) and [External Client App OAuth settings](https://help.salesforce.com/s/articleView?id=sf.configure_external_client_app_oauth_settings.htm&language=en_US&type=5).

The requested scopes are `api` and `refresh_token`.
Enable their corresponding app permissions in Salesforce; these do not grant object, field or record permissions that the connected user lacks.
Org edition, API access, app policy, user permission sets, object CRUD, field-level security and sharing still govern requests.
Do not substitute a Salesforce username/password flow or assume Tableau sign-in establishes Salesforce access.

Personal ownership is the template default: each viewer connects their own Salesforce user through `service.connect(definitionId)`.
A shared definition is also supported when an operator deliberately connects one Salesforce identity for the definition's audience.
The app's actions then use that connected identity, not each viewer's Salesforce identity.
Select the ownership model before connection; a failed personal request never falls back to a shared connection.
An operator must finish the shared browser authorization flow through the existing service operator Connect action.

The service's OAuth flow owns state, S256 challenge/verifier, code exchange and its registered callback.
Native provider requests use manual redirect handling and never follow a returned location to another host.
The token response's `instance_url` is not mapped as routing configuration or silently added to `apiHosts`.
If Salesforce changes a tenant domain, update/redefine the connection explicitly and reconnect according to the normal generation rules.

### Refresh limitation

The template stores the supplied refresh token and identifies OAuth `invalid_grant` as rejection of the grant.
The protocol engine can perform the configured form refresh exchange and preserve the existing refresh token when a refresh response omits it.
However, Salesforce's ordinary session token response supplies no `expires_in`; the template does not invent an expiry from `issued_at` or assume one session timeout fits every org.
The current engine treats a token with no known expiry as reusable and does not automatically refresh or replay a business request after `INVALID_SESSION_ID`.
If the session becomes invalid, reconnect through Connect to establish fresh authorization before the app explicitly resumes work.
Do not describe this template as unattended Salesforce session renewal.
Salesforce explains session-dependent renewal in its [refresh-token flow](https://developer.salesforce.com/docs/platform/mobile-sdk/guide/oauth-refresh-token-flow.html).

## Bind named operations

Attach only the actions the app needs through the normal operator operation map.
For example, save the following as `operations.json`, replace the example origin with the configured org and apply `tdas definitions update salesforce-work operations.json`:

```json
{
  "operations": {
    "salesforce.sobjects.list": {
      "contractMajor": 1, "enabled": true,
      "options": { "tenantOrigin": "https://tenant.invalid", "apiVersion": "68.0" }
    },
    "salesforce.query": {
      "contractMajor": 1, "enabled": true,
      "options": { "tenantOrigin": "https://tenant.invalid", "apiVersion": "68.0" }
    }
  }
}
```

Replace `https://tenant.invalid` with the real lowercase canonical origin; the reserved marker is intentionally rejected by the named option schema.
Add other operations below with the same tenant/version options when needed.
When updating an existing operation map, retain the entries that should continue to work because the map replaces existing bindings.
Named operations accept authorization-code or separately provisioned static credentials, with Bearer placement configured by the definition.
A static token does not acquire or refresh an OAuth grant.

| Operation | Native request and result |
| --- | --- |
| `salesforce.versions.list` | GET `/services/data/`; returns the tenant's available version list. |
| `salesforce.sobjects.list` | GET `/services/data/vVERSION/sobjects/`; returns visible sObject metadata. |
| `salesforce.sobjects.describe` | GET one exact `sObject` description, retaining field metadata, flags and additional properties. |
| `salesforce.query` | GET one SOQL page using URL-encoded `soql`; returns `records`, `totalSize`, `done` and any `nextRecordsUrl`. |
| `salesforce.query-more` | GET one strict relative locator from `nextRecordsUrl` on the same tenant/version. |
| `salesforce.records.get` | GET one exact `sObject` and 15/18-character `recordId`, optionally selecting `fields`. |
| `salesforce.records.create` | POST a nonempty field map for one sObject; retains the confirmed ID from HTTP 201. |
| `salesforce.records.delete` | DELETE one exact object/record; a confirmed HTTP 204 retains its requested ID. |
| `salesforce.records.update` | PATCH one exact object/record with a nonempty field map; a confirmed HTTP 204 returns that requested ID and `success: true`. |

The provider validates identifier syntax and request shape, while Salesforce validates the actual object, field values, required fields and permissions.
Describe fields before constructing an editor; do not assume metadata from one org matches another.
See [sObject Describe](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-describe.html), [record creation](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-basic-info.html) and [record rows](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-retrieve.html).
These operations handle one record each, with no composite batches or multi-call transaction that could conceal partial successes.
For batch/composite or analytics requests, use native routing and inspect every provider-specific subresult.

## Query and create from a Data App

Named results have `{ outcome, httpStatus, data, errors }`.
A Salesforce REST error response is returned with `outcome: "error"`, no data, and normalized safe error codes/field names; check this even when the service capability call completed normally.
Known Salesforce codes are retained, while unknown codes become `UNKNOWN_ERROR` and arbitrary upstream diagnostic messages are omitted.
Malformed JSON/envelopes, response-bound failures and rate limits throw the corresponding shared `provider-*` ServiceError.
Use the native path when the app needs the original Salesforce error body.

```ts
const definition = "salesforce-work";
const page = await service.capability<{
  outcome: "success" | "error";
  data: { records: Record<string, unknown>[]; done: boolean; nextRecordsUrl?: string } | null;
  errors: { code: string; fields: string[] }[];
}>(definition, "salesforce.query", { soql: "SELECT Id, Name FROM Account LIMIT 25" });
if (page.outcome !== "success" || !page.data) throw new Error("Salesforce query failed");
const accounts = page.data.records;
if (!page.data.done && page.data.nextRecordsUrl) {
  const next = await service.capability(definition, "salesforce.query-more", {
    nextRecordsUrl: page.data.nextRecordsUrl,
  });
}
```

SOQL is a read/query language, not a safe string-template system for untrusted filter values.
Construct queries from validated app inputs and Salesforce's documented literal escaping rules; do not concatenate arbitrary user text into SOQL syntax.
The package encodes the full query parameter but does not claim that URL encoding prevents SOQL injection.
Each response is one page; a page can contain fewer records than an assumed batch size.
Continue only using `done` and the returned locator, not a guessed numeric offset.
The [Query resource](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-query.html) and [SOQL pagination example](https://developer.salesforce.com/docs/platform/api-rest/guide/dome-query.html) describe this contract.

`query-more` accepts only `/services/data/vCONFIGURED_VERSION/query/LOCATOR` with a locator containing letters, digits, underscores or hyphens.
It rejects absolute URLs, protocol-relative URLs, another API version, percent-encoded paths, query strings, dot segments and unrelated resources before issuing a request.
It does not follow a returned URL automatically or append the original SOQL to a locator request.

A native request for an endpoint outside the named package uses the same exact tenant definition:

```ts
const response = await service.fetch("salesforce-work", "/services/data/v68.0/limits", {
  method: "GET", headers: { Accept: "application/json" },
});
if (!response.ok) throw new Error(`Salesforce HTTP ${response.status}`);
const limits = await response.json();
```

Named JSON responses use the shared 8 MiB decoded bound.
A provider 429 exposes a valid whole-seconds `Retry-After` as `ServiceError.retryAfterSeconds`; Salesforce can also report limits via `REQUEST_LIMIT_EXCEEDED` in another error status.
No operation retries a write, refreshes after a provider failure, or follows redirects.
Preserve confirmed record IDs and inspect Salesforce after an interrupted create/update before considering another write.
A transport failure or invalid response does not establish that Salesforce applied no mutation.
See [Salesforce status/error responses](https://developer.salesforce.com/docs/platform/api-rest/guide/errorcodes.html).

## Verification

`node --test test/salesforce.test.ts` covers the reserved template, canonical production/sandbox binding options, identifier validation, captured native requests through discovery/query/create/update/delete, exact continuation validation, safe REST error codes, HTTP 201/204 outcomes, malformed responses, rate limits and no retries.
A synthetic protocol test uses the real token-request and token-mapping functions to verify form client authentication, code verifier forwarding, refresh parameters, tenant endpoint selection, omitted expiry and refusal to adopt `instance_url` as credential routing state.
It does not establish live consent, org policy, token expiry/refresh timing, object permissions or end-to-end deployed Salesforce access.
No private Salesforce account, real credential or remote record mutation was used.

## Bulk API 2.0 Query lifecycle

Four additional operations extend the existing package for asynchronous read extraction through the same exact tenant and pinned API version.
No ingest, record mutation, job deletion, parallel-download URL following or platform-event subscription is added.
The shared tenant/version option schema now lives in `src/extensions/salesforce/config.ts`; ordinary REST behavior and templates remain unchanged.

| Operation | Request under `/services/data/v{apiVersion}` | Contract |
| --- | --- | --- |
| `salesforce.bulk.query.create` | `POST /jobs/query` | Create one asynchronous query/queryAll job using COMMA CSV with LF line endings. |
| `salesforce.bulk.query.get` | `GET /jobs/query/{jobId}` | Read current state, identity and selected counters. |
| `salesforce.bulk.query.abort` | `PATCH /jobs/query/{jobId}` | Explicitly request state Aborted for a pending job. |
| `salesforce.bulk.query.results` | `GET /jobs/query/{jobId}/results` | Read one bounded completed-job CSV result set with opaque locator paging. |

The official [create reference](https://developer.salesforce.com/docs/platform/api-asynch/guide/query-create-job.html), [job information reference](https://developer.salesforce.com/docs/platform/api-asynch/guide/query-get-one-job.html), [abort reference](https://developer.salesforce.com/docs/platform/api-asynch/guide/query-abort-job.html), and [result reference](https://developer.salesforce.com/docs/platform/api-asynch/guide/query-get-job-results.html) define the routes, Bearer authentication and lifecycle.
These resources are available from API version 47.0 onward; this package continues using its existing explicit supported-version options rather than a moving latest alias.
The same tenant connection and normal Salesforce API/data permissions apply.
A valid configuration does not establish Bulk entitlement, object/field visibility or access to another user's jobs.

### Submit, persist identity, inspect status

Call create with `{ "soql": "SELECT Id, Name FROM Account", "operation": "query" }`.
The default query operation excludes deleted/archived rows.
`queryAll` is explicit and can include merged/deleted records and archived Task/Event data under Salesforce's documented semantics.
The request fixes contentType CSV, columnDelimiter COMMA and lineEnding LF so the named result reader has a clear data contract.
No upload-complete step is required for a query job; successful creation normally returns UploadComplete and starts asynchronous processing.

SOQL must begin with SELECT, but the helper is not a full SOQL parser or query planner.
Salesforce rejects unsupported Bulk Query constructs, including GROUP BY, OFFSET, TYPEOF, aggregate functions such as COUNT(), compound fields/FIELDS(), and parent-to-child relationship queries, as documented in the create reference.
Use individual address/geolocation components and supported child-to-parent relationships when appropriate.
Creating a reporting job consumes provider resources and allocations even though it does not change business records.
No job create or abort request is retried automatically.

Persist the confirmed jobId, tenant and API version from the response before continuing.
Then call get with that jobId until the returned state is terminal, using caller-managed bounded polling/backoff.
The helper performs one request and does not run a hidden polling loop.
The [job-state reference](https://developer.salesforce.com/docs/platform/api-asynch/guide/bulk-api-2-job-states.html) defines UploadComplete/InProgress as pending and JobComplete/Failed/Aborted as terminal.
Named output maps them to pending, complete, failed and aborted respectively while retaining the projected native job record and actual HTTP status.
Job metadata includes selected object/operation/date/version/format and processing counters when present; raw provider error messages and query-owner details are omitted.

A create interrupted before a confirmed ID has an unknown outcome and can already have created a job.
Do not blindly resubmit the query; inspect Salesforce's job inventory or UI before deciding whether another create is needed.
If a valid job ID is present in an otherwise malformed successful create response, the result retains that confirmed ID for recovery.
Subsequent failures always retain the supplied known job ID.
The helper never turns a decoding/transport error into proof that no job exists.

Abort sends exactly `{ "state": "Aborted" }` for an explicit job ID.
The official API allows this only for UploadComplete/InProgress jobs, and requires the creator or Manage Data Integrations permission.
A returned Aborted state confirms cancellation; another returned state remains visible instead of being reported as a successful abort.
No business record is changed and no result/job deletion is requested.

### Bounded CSV result sets

Fetch results only after JobComplete, using the same tenant/API version that created the job; Salesforce returns HTTP 409 for a version mismatch.
For example, pass `{ "jobId": "750000000000001AAA", "maxRecords": 1000 }` with your confirmed real job ID.
The reader requests text/csv and identity transfer encoding, and supports the COMMA UTF-8 CSV dialect produced by named creates.
Jobs created elsewhere with a different delimiter or unsupported encoding require a native reader with the correct format rather than guessing.
The parser supports quoted commas, embedded line breaks, doubled quotes, LF/CRLF records and a UTF-8 BOM.
It returns `columns` and ordered `rows` as arrays of text cells, preserving empty strings, decimal text, leading zeros and large numeric values without coercion into JSON numbers, dates or inferred nulls.
Duplicate/empty headers, inconsistent row widths, malformed quoting and invalid UTF-8 fail explicitly.

Each result call is bounded locally to maxRecords 1-10,000 (default 1,000), 8 MiB of CSV and 500 columns.
These are helper bounds, not Salesforce's maximum extraction/file size.
Reduce maxRecords when wide rows exceed the byte limit; oversized results are never silently truncated or reported as complete.
A header-only CSV with zero records is preserved as empty rows.
Returned row count must match Sforce-NumberOfRecords.

Sforce-Locator is the sole continuation source.
A provider value of the literal string null becomes JSON null and marks the last result set.
Otherwise, copy the opaque locator into the next request with unchanged tenant, version, job and format.
Do not guess/decode a locator or substitute a REST query-more URL.
No result page is fetched automatically and no returned URL is followed or given credentials.
A complete result-set response with a non-null locator is one page, not completion of the entire download.
The official result reference documents that a locator is stable while the job exists and can be used to retrieve that same set again.
This supports deliberate page recovery after a local read failure without creating another query job.

### Outcomes, limits and verification

Bulk operations use an explicit lifecycle envelope rather than the ordinary REST success/error wrapper.
Outcome can be pending, complete, failed, aborted, error, unknown or rate-limited, with actual HTTP status when known, confirmed jobId when available, selected job/result evidence and a safe errorCode.
HTTP 429 retains Retry-After whole seconds when present and does not replay.
Other HTTP errors retain status and safe known Salesforce error codes; malformed/raw bodies never appear in public errors.
Transport/decode failures preserve known identity with an unknown outcome and no row-success claim.
Known Failed state uses BULK_JOB_FAILED without exposing arbitrary provider error text.

The [Bulk limits reference](https://developer.salesforce.com/docs/platform/salesforce-app-limits-cheatsheet/guide/salesforce-app-limits-platform-bulkapi.html) documents query-job allocations, storage and result lifespan.
At implementation time it lists 10,000 query jobs and 1 TB of generated query results per rolling 24 hours, with current remaining values available through the org limits API.
Query results are available within seven days of completion; terminal jobs are eventually deleted according to provider retention.
Download and persist needed results promptly rather than treating job IDs as durable data storage.
The helper does not override provider quotas, fetch parallel-result manifests or claim support for pilot/beta job-result events.

`test/salesforce-bulk.test.ts` adds a synthetic registered-template lifecycle, exact tenant/version wire checks, confirmed-ID recovery, explicit states, CSV quoting/null-text/decimal behavior, count/locator checks, final empty results, malformed/type/oversize failures, 404/429 and no replay.
Together with the existing Salesforce suite, `node --test test/salesforce.test.ts test/salesforce-bulk.test.ts` passes fourteen tests.
These are local contracts; no live org, credentials, Bulk job, SOQL execution, result data, abort or provider allocation was used.
