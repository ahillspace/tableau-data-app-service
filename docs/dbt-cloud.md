# dbt Cloud reporting

The `dbt-cloud` package provides eight reporting operations for dbt platform jobs, runs, environments, artifacts and Discovery metadata.
It does not run dbt commands, trigger or cancel jobs, modify environments or query warehouse business rows.
Each invocation makes one upstream request with no automatic retry or polling loop.
The caller decides when to poll `dbt-cloud.runs.get` and when to stop.
Semantic Layer metric queries are a separate API and are not represented as Administrative or Discovery operations.

## Separate account access URLs and credentials

Create the `dbt-cloud` Administrative API definition and, if needed, the separate `dbt-cloud-discovery` definition.
Replace their reserved `.invalid` origins with the exact API origins shown in **Account settings > Access URLs** before saving.
Configure named bindings with the same `options.apiOrigin` as their definition's allowlisted origin.
Administrative bindings also fix `options.accountId`; Discovery bindings fix `options.environmentId`.
Do not use the browser UI URL as an assumed API URL or derive a Discovery URL by blindly inserting `metadata` into another hostname.
The current [access URL reference](https://docs.getdbt.com/docs/platform/about-platform/access-regions-ip-addresses) documents account prefixes, regions and routing subdomains.
Examples of Discovery deployment formats are `https://ACCOUNT_PREFIX.metadata.REGION.dbt.com/graphql` and the single-tenant routing-subdomain variant.
These are patterns for operator setup, not wildcard credential destinations.
The native router's configured exact host allowlist remains authoritative when binding options specify a syntactically valid origin.
The provider never follows a URL returned by dbt.

Both templates seal one token and use `Authorization: Token TOKEN`.
The [API access overview](https://docs.getdbt.com/docs/dbt-apis/overview) distinguishes personal access tokens from service account tokens.
For Administrative reads, select a token with the minimum account/project permissions necessary to view the requested resources.
A personal token follows its user's authority; service tokens have their configured permissions and project grants.
Do not assume that an empty OAuth `scopes` array grants upstream permissions: these presets use static tokens rather than OAuth scope negotiation.
Static credentials do not refresh automatically; replace a rotated or revoked token through the service's normal credential setup.

Discovery requires a suitable service token, typically **Metadata Only**, according to its [authorization guide](https://docs.getdbt.com/docs/dbt-apis/discovery-querying).
A Metadata Only token is not a promise that Administrative API job/run requests will work.
Keep the definitions distinct even if an operator deliberately uses a service token that is authorized for both APIs.
The Discovery preset defaults to shared ownership for an operator-managed service token and a deliberately configured audience.
The Administrative preset defaults to personal ownership; choose shared ownership explicitly when installing a service token for an audience.
A shared token uses one upstream identity and does not reproduce per-viewer dbt permissions.
Plan eligibility, account/project permissions and metadata availability remain dbt's authority.
No operation grants permissions or creates tokens.

## Operations and pagination

| Operation | API request |
| --- | --- |
| `dbt-cloud.jobs.list` | GET `/api/v2/accounts/{accountId}/jobs/` with optional project/environment filters. |
| `dbt-cloud.jobs.get` | GET `/api/v2/accounts/{accountId}/jobs/{jobId}/`. |
| `dbt-cloud.runs.list` | GET `/api/v2/accounts/{accountId}/runs/` with optional job/project/environment filters. |
| `dbt-cloud.runs.get` | GET `/api/v2/accounts/{accountId}/runs/{runId}/`. |
| `dbt-cloud.environments.list` | GET `/api/v3/accounts/{accountId}/projects/{projectId}/environments/`. |
| `dbt-cloud.artifacts.list` | GET `/api/v2/accounts/{accountId}/runs/{runId}/artifacts/`. |
| `dbt-cloud.manifest.nodes` | GET the selected run's `manifest.json`, then project one local node page. |
| `dbt-cloud.discovery.models` | POST `/graphql` with a fixed environment applied-model query. |

The [Administrative API guide](https://docs.getdbt.com/docs/dbt-apis/admin-api) recommends v3 where available and retains v2 for routes not yet migrated.
The implementation uses the actual route versions in dbt's published [v2](https://github.com/dbt-labs/dbt-cloud-openapi-spec/blob/master/openapi-v2.yaml) and [v3 OpenAPI](https://github.com/dbt-labs/dbt-cloud-openapi-spec/blob/master/openapi-v3.yaml) contracts.
It does not rewrite jobs or runs to an invented v3 equivalent.

Administrative list inputs use `limit` 1-100, default 50, and `offset`, default zero, with stable ID ordering.
Keep the same filters while advancing the offset.
Outputs retain `status.is_success`, optional status code and `extra.pagination.count/total_count`; upstream status messages and arbitrary extras are omitted.
Stop when a page is short/empty or the next offset reaches `total_count`.
These are offset pages, not snapshot cursors, and concurrent edits can change a scan's membership.
HTTP 200 with `status.is_success: false` is a `dbt-api-error`, never an empty successful result.
HTTP failures, 429, malformed JSON and oversized decoded JSON become normalized provider errors without a retry.

Job output includes identities and descriptive metadata, omitting execution commands and other unexpected fields.
Run output retains the numeric upstream status, available humanized status, terminal flags and timestamps.
The upstream documented statuses are 1 queued, 2 starting, 3 running, 10 success, 20 error and 30 cancelled.
Unknown future numeric statuses remain visible rather than being coerced into success.
Logs, database credentials, artifact storage URLs and arbitrary related objects are excluded from named outputs.
Artifact listing returns filenames only; the provider does not treat a returned filename as authority to fetch an arbitrary path.

## Reporting recipes

Attach the relevant operations to the same Administrative definition, here named `dbt-admin`.
The existing Service SDK calls can first list a queue and then inspect one run:

```ts
const queue = await service.capability<{
  data: { id: number; status: number }[];
  extra: { pagination: { count: number; total_count: number } };
}>("dbt-admin", "dbt-cloud.runs.list", { jobId: 42, limit: 50, offset: 0 });
const run = queue.data[0];
if (run) {
  const detail = await service.capability("dbt-admin", "dbt-cloud.runs.get", { runId: run.id });
  renderRun(detail);
}
```

The snippet performs separate explicit reads; neither the provider nor SDK establishes a background poller.
Use a bounded application timer, cancellation and an appropriate refresh interval for monitoring.
A run failure is reporting data, not an API transport success claim about the dbt build.
No named trigger is installed, so viewing a queue cannot enqueue a build or consume warehouse execution through this provider.

## Artifact and manifest limits

`dbt-cloud.manifest.nodes` accepts `runId`, optional integer `step` starting at one, and a local `limit`/`offset`.
Omitting `step` selects the last run step.
The local page `offset` still starts at zero.
It downloads only the fixed `manifest.json` artifact through the authenticated Administrative route.
It sorts manifest `nodes` keys and returns a page containing `uniqueId`, name, resource type, optional description and direct dependency IDs.
It returns selected manifest version/timestamp metadata, `totalNodes` and `nextOffset` or null.
This page excludes sources, macros, documentation and other manifest maps, so `totalNodes` is not the count of every resource in the dbt project.
Node dependencies may refer to resources in those other maps.
Raw/compiled SQL, environment metadata, executable commands and arbitrary artifact fields are not returned.

Pagination here is **local projection after downloading the entire artifact**, not upstream range fetching.
The service's 8 MiB decoded JSON bound still applies, and each page invocation downloads the artifact again.
This is suitable for small manifests and fixed historical runs, not a scalable manifest export service.
Use native `service.fetch` for other permitted artifacts or transport formats, and design separate bounded artifact processing for larger manifests.
An artifact can be absent if the run did not save it or the selected step did not generate it.
The provider does not fall back to another run, job's latest artifact or arbitrary storage URL after a failure.

## Discovery metadata and lineage

Bind `dbt-cloud.discovery.models` to the Discovery definition, here `dbt-discovery`, with fixed `environmentId` and exact `apiOrigin`.
It selects applied model identities, descriptive relation metadata, latest run/success IDs, run status/completion timestamp and direct parent identities.
It does not return executable SQL or arbitrary metadata blobs.
These are latest applied-state observations, not a guarantee that every node came from one job run or one transactional snapshot.
The [state and lineage examples](https://docs.getdbt.com/docs/dbt-apis/discovery-use-cases-and-examples) describe applied versus definition metadata and run-level alternatives.

```ts
const page = await service.capability<{
  outcome: "success" | "partial" | "error" | "unavailable";
  data: { environment: { applied: { models: {
    edges: { node: { uniqueId: string; name: string } }[];
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  } } | null } | null } | null;
  errors: { path?: (string | number)[]; extensions?: { code?: string } }[];
}>("dbt-discovery", "dbt-cloud.discovery.models", { first: 100 });
const models = page.data?.environment?.applied?.models;
if (page.outcome === "success" && models?.pageInfo.hasNextPage) {
  const next = await service.capability("dbt-discovery", "dbt-cloud.discovery.models", {
    first: 100, after: models.pageInfo.endCursor,
  });
  renderMetadata(next);
}
```

`first` is explicitly bounded to the documented 1-500 environment connection range.
Pass the exact opaque `endCursor` as `after` while keeping the same definition, environment and query semantics.
Do not replace it with a node's `uniqueId` or follow it as a URL.
A successful next-page indicator without a nonempty cursor is rejected.
The package uses environment `edges/node/pageInfo` pagination, not the different job-based `paginationCursor` flat-list protocol.
GraphQL HTTP 200 errors retain safe error paths/codes and available projected data with outcome `partial` or `error`.
A null environment/applied state without errors is `unavailable`, not a successful empty model inventory.
Error text and unknown extension fields are omitted.
A partial outcome requires application handling; it must not be silently used as a complete lineage export.

## Verification

Six synthetic tests capture all eight operation requests, v2/v3 routes, sealed token placement and pagination inputs.
They cover metadata projection, manifest sorting/dependencies, GraphQL partial/error/null outcomes, unsafe origins, malformed envelopes and single-call 429 behavior.
No private dbt account, token, artifact or job was accessed and no build was triggered.
These tests establish request and response contracts, not deployment plan eligibility, live permission grants, metadata freshness or a successful private GraphQL execution.
